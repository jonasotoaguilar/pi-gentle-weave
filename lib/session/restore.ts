/**
 * Restoration of an archived workspace (PRD 4.5).
 *
 * Archival keeps the registry record, its tombstone, the branch and every conversation
 * association. Restore revives exactly that state: the workspace is recreated from the recorded
 * recovery revision (or the branch the tombstone recorded) and its branch, never from "latest
 * main". A directory that still holds the same worktree is reused instead of recreated. Any dirty
 * or unverifiable fact fails closed, the operation is journalled, a second call is idempotent and
 * nothing is ever deleted.
 *
 * The lifecycle engine exports no restore operation and keeps its lock, lease and work-state
 * helpers private, so this module reuses the public pieces: the registry locks and leases, the
 * exported `GitOps` layer and the registry record itself.
 */

import { isAbsolute, resolve } from "node:path";
import type { WorkspaceConfig } from "../config.ts";
import type { StatusFacts } from "../git/index.ts";
import { type GitOps, gitOps, WorkspaceNotFoundError } from "../lifecycle/index.ts";
import { ensureSharedOdd } from "../lifecycle/odd-shared.ts";
import { createDebugLog } from "../observability/index.ts";
import {
  acquireParentLock,
  acquireRepoLock,
  defaultStateDir,
  getLease,
  isOwnerAlive,
  isProcessAlive,
  type LockHandle,
  type Registry,
} from "../registry/index.ts";
import type { Clock, RepositoryRecord, WorkspaceId, WorkspaceRecord } from "../types.ts";
import { canonicalPath, errorMessage, pathExists } from "./paths.ts";

export type RestoreRefusalCode =
  | "not-archived"
  | "no-recoverable-state"
  | "revision-missing"
  | "uncommitted-work"
  | "unknown-state"
  | "blocked"
  | "failed";

/** Explicit alternative when the recorded state cannot be restored at all. */
export interface ContinueElsewhere {
  action: "continueElsewhere";
  workspaceId: WorkspaceId;
  detail: string;
}

export interface RestoreRefusal {
  restored: false;
  /** Machine-readable cause. */
  code: RestoreRefusalCode;
  /** Why the workspace was not restored; safe to show to the user. */
  reason: string;
  /**
   * Whether the archived history (branch, revision, conversations) still exists, so the workspace
   * can be returned to an active state once the blocker is resolved.
   */
  recoverable: boolean;
  /** Offered when `recoverable` is false: continue in another workspace instead of restoring. */
  continueElsewhere: ContinueElsewhere | null;
}

export interface RestoreSuccess {
  restored: true;
  workspace: WorkspaceRecord;
}

export type RestoreResult = RestoreSuccess | RestoreRefusal;

/**
 * Proof of the exact writer lease this caller already holds on a workspace: the lease's
 * generation fencing token together with its owner session id. A session id alone never
 * proves ownership — another live process may carry the same saved session id.
 */
export interface OwnLeaseProof {
  sessionId: string;
  generation: number;
}

export interface RestoreArchivedWorkspaceInput {
  workspaceId: WorkspaceId;
  /** Path whose Git identity must be the repository that owns the workspace. */
  repoPath: string;
  registry: Registry;
  config: WorkspaceConfig;
  /** Directory holding the cross-process lock files. Defaults to the state directory. */
  lockDir?: string;
  clock?: Clock;
  /** Per-operation Git overrides (adapters, tests). */
  git?: Partial<GitOps>;
  /**
   * Proof of a live writer lease the CALLER itself already holds on this
   * workspace. Such a lease does not block the caller's own restore (it is the
   * gate that excludes every other writer); another session's live lease, a
   * same-session-id lease at a different generation, and any unverifiable
   * lease, still refuse exactly as without this field.
   */
  ownLease?: OwnLeaseProof;
}

/** Journal scope of an operation bound to one workspace (the lifecycle scope convention). */
function workspaceScope(workspaceId: WorkspaceId): string {
  return `workspace:${workspaceId}`;
}

/**
 * Restore an archived workspace to `active`, preserving its branch, revision, identity, ODD
 * metadata and conversation associations.
 */
export async function restoreArchivedWorkspace(
  input: RestoreArchivedWorkspaceInput,
): Promise<RestoreResult> {
  const git = gitOps(input.git);
  const workspace = input.registry.workspaces.get(input.workspaceId);
  if (workspace === null) throw new WorkspaceNotFoundError(input.workspaceId);

  const refuse = (
    code: RestoreRefusalCode,
    reason: string,
    recoverable: boolean,
  ): RestoreRefusal => ({
    restored: false,
    code,
    reason,
    recoverable,
    continueElsewhere: recoverable
      ? null
      : {
          action: "continueElsewhere",
          workspaceId: workspace.id,
          detail:
            `The archived history of workspace ${workspace.displayName} stays intact. ` +
            "Continue in another workspace instead: create one explicitly from the current base " +
            "and leave this record archived; it is never recreated from a revision nobody recorded.",
        },
  });

  if (workspace.kind !== "root") {
    return refuse(
      "not-archived",
      `only root workspaces are archived and restored: ${workspace.id}`,
      true,
    );
  }

  const repository = input.registry.repositories.get(workspace.repositoryId);
  if (repository === null) {
    return refuse(
      "unknown-state",
      `the repository of workspace ${workspace.id} is not registered: ${workspace.repositoryId}`,
      true,
    );
  }
  const resolved = await resolveRepositoryAt(git, input.repoPath);
  if (resolved === null) {
    return refuse(
      "unknown-state",
      `the Git repository at ${input.repoPath} cannot be resolved`,
      true,
    );
  }
  if ((await canonicalPath(resolved.commonDir)) !== (await canonicalPath(repository.commonDir))) {
    return refuse(
      "unknown-state",
      `${input.repoPath} is not the repository that owns workspace ${workspace.id}`,
      true,
    );
  }

  // Idempotent: an active workspace that still holds its worktree is already restored. An
  // active workspace whose directory is gone falls through to the same restore flow as an
  // archived or missing one, so on-demand recovery recreates it from its recorded state.
  if (workspace.lifecycle === "active") {
    const state = await directoryState(git, repository, workspace);
    if (state.kind === "own") {
      const cleared = workspace.closed
        ? input.registry.workspaces.setClosed(workspace.id, false)
        : workspace;
      return { restored: true, workspace: cleared };
    }
    if (state.kind === "foreign") {
      return refuse(
        "unknown-state",
        `workspace ${workspace.id} is active but ${workspace.path} does not hold its worktree: ${state.detail}`,
        true,
      );
    }
  } else if (workspace.lifecycle !== "archived" && workspace.lifecycle !== "missing") {
    return refuse(
      "not-archived",
      `workspace ${workspace.id} is ${workspace.lifecycle}, not archived; resume it instead of restoring it`,
      true,
    );
  }

  const tombstone = lastTombstone(input.registry, workspace.id);
  const revision = workspace.recoveryRevision ?? tombstone?.recoveryRevision ?? null;
  const branch = workspace.branch ?? tombstone?.branch ?? null;
  if (revision === null && branch === null) {
    return refuse(
      "no-recoverable-state",
      `no recovery revision and no branch were recorded for workspace ${workspace.id}`,
      false,
    );
  }

  const source = await resolveSource(git, repository, revision, branch, refuse);
  if ("refusal" in source) return source.refusal;

  const state = await directoryState(git, repository, workspace);
  if (state.kind === "foreign") {
    return refuse(
      "unknown-state",
      `${workspace.path} holds something this workspace does not own: ${state.detail}`,
      true,
    );
  }
  if (state.kind === "own") {
    const refusal = await reusableDirectoryRefusal(git, workspace, source);
    if (refusal !== null) return refusal;
  }

  if (workspace.pendingMove !== null) {
    return refuse(
      "blocked",
      `the relocation of workspace ${workspace.id} to ${workspace.pendingMove.toPath} is still pending`,
      true,
    );
  }
  const lease = leaseRefusal(input.registry, workspace.id, input.ownLease);
  if (lease !== null) return refuse("blocked", lease, true);
  const unfinished = input.registry.journal
    .listIncomplete(workspaceScope(workspace.id))
    .filter((entry) => entry.operation !== "workspace_restore");
  if (unfinished.length > 0) {
    return refuse(
      "unknown-state",
      `an unfinished ${unfinished[0]?.operation ?? "operation"} of workspace ${workspace.id} must be resolved first`,
      true,
    );
  }

  const locks = await acquireRestoreLocks(input, repository);
  if ("refusal" in locks) return refuse("blocked", locks.refusal, true);
  try {
    return await restoreLocked(input, git, repository, workspace, source, state);
  } finally {
    for (const handle of [...locks.handles].reverse()) handle.release();
  }
}

async function restoreLocked(
  input: RestoreArchivedWorkspaceInput,
  git: GitOps,
  repository: RepositoryRecord,
  workspace: WorkspaceRecord,
  source: RestoreSource,
  directory: DirectoryState,
): Promise<RestoreResult> {
  // Re-read under the lock: another process may have restored the workspace meanwhile.
  const current = input.registry.workspaces.get(workspace.id);
  if (current === null) throw new WorkspaceNotFoundError(workspace.id);
  if (current.lifecycle === "active" && directory.kind === "own")
    return { restored: true, workspace: current };
  if (current.lifecycle === "active" && directory.kind === "foreign") {
    return {
      restored: false,
      code: "unknown-state",
      reason: `workspace ${workspace.id} is active but ${workspace.path} does not hold its worktree: ${directory.detail}`,
      recoverable: true,
      continueElsewhere: null,
    };
  }
  if (
    current.lifecycle !== "archived" &&
    current.lifecycle !== "missing" &&
    current.lifecycle !== "active"
  ) {
    return {
      restored: false,
      code: "not-archived",
      reason: `workspace ${workspace.id} is ${current.lifecycle}, not archived any more`,
      recoverable: true,
      continueElsewhere: null,
    };
  }

  // Re-check the lease under the lock, before any journal entry or materialization:
  // a writer who took the lease between the pre-lock check and lock acquisition
  // must still refuse the restore instead of racing it. The caller's own live
  // lease (when `ownLease` proves its exact generation) remains the one permitted holder.
  const lease = leaseRefusal(input.registry, workspace.id, input.ownLease);
  if (lease !== null) {
    return {
      restored: false,
      code: "blocked",
      reason: lease,
      recoverable: true,
      continueElsewhere: null,
    };
  }

  const debug = createDebugLog({
    stateDir: input.lockDir ?? defaultStateDir(),
    enabled: input.config.debug,
    ...(input.clock === undefined ? {} : { clock: input.clock }),
  });
  const startedAt = Date.now();
  const journalId = input.registry.journal.start(
    workspaceScope(workspace.id),
    "workspace_restore",
    {
      workspaceId: workspace.id,
      path: workspace.path,
      branch: source.branch,
      revision: source.commit,
      reusedDirectory: directory.kind === "own",
    },
  );
  try {
    const adminDir =
      directory.kind === "own"
        ? directory.adminDir
        : await materialize(git, repository, workspace, source);
    if ((await git.readIdentityMarker(adminDir)) !== workspace.id) {
      await git.writeIdentityMarker(adminDir, workspace.id);
    }
    // Materialized (or reused) without going through creation: re-assert the shared
    // `odd/tasks` layout from the recorded recovery revision, exactly as creation does.
    await ensureSharedOdd({
      primaryPath: repository.primaryPath,
      workspacePath: workspace.path,
      baseRevision: source.commit,
      runGit: git.runGit,
    });
    const restored = input.registry.workspaces.markCreated(workspace.id, {
      gitAdminDir: adminDir,
      branch: source.branch,
      lifecycle: "active",
      closed: false,
    });
    input.registry.journal.complete(journalId, {
      workspaceId: workspace.id,
      path: workspace.path,
      branch: source.branch,
      revision: source.commit,
      reusedDirectory: directory.kind === "own",
    });
    debug.log("restore", {
      workspace: workspace.id,
      path: restored.path,
      branch: restored.branch,
      outcome: "restored",
      durationMs: Date.now() - startedAt,
    });
    return { restored: true, workspace: restored };
  } catch (error) {
    const reason = errorMessage(error);
    input.registry.journal.fail(journalId, { workspaceId: workspace.id, error: reason });
    debug.log("restore", {
      workspace: workspace.id,
      path: workspace.path,
      outcome: "failed",
      durationMs: Date.now() - startedAt,
      reason,
    });
    return {
      restored: false,
      code: "failed",
      reason: `workspace ${workspace.id} could not be restored: ${reason}`,
      recoverable: true,
      continueElsewhere: null,
    };
  }
}

/** Recreate the worktree from the recorded source and return its administrative directory. */
async function materialize(
  git: GitOps,
  repository: RepositoryRecord,
  workspace: WorkspaceRecord,
  source: RestoreSource,
): Promise<string> {
  // A directory deleted outside Git leaves a stale registration at this path that makes
  // `worktree add` refuse it. This path's directory is absent (checked by the caller), so
  // dropping its registration is safe; when no registration remains the remove simply fails.
  await git
    .removeWorktree(repository.primaryPath, workspace.path, { force: true })
    .catch(() => undefined);
  const branch = source.branch;
  if (branch === null) {
    await git.createWorktree({
      repoPath: repository.primaryPath,
      path: workspace.path,
      detach: true,
      startPoint: source.commit,
    });
  } else if ((await resolveCommit(git, repository.primaryPath, `refs/heads/${branch}`)) !== null) {
    // The preserved branch is checked out at its own tip; that tip contains the recorded revision.
    await git.createWorktree({
      repoPath: repository.primaryPath,
      path: workspace.path,
      startPoint: branch,
    });
  } else {
    await git.createWorktree({
      repoPath: repository.primaryPath,
      path: workspace.path,
      branch,
      startPoint: source.commit,
    });
  }
  const adminDir = await git.adminDir(workspace.path);
  if (adminDir === null) {
    throw new Error(`the restored worktree has no administrative directory: ${workspace.path}`);
  }
  const marker = await git.readIdentityMarker(adminDir);
  if (marker !== null && marker !== workspace.id) {
    throw new Error(`${workspace.path} belongs to workspace ${marker}`);
  }
  return adminDir;
}

interface RestoreSource {
  commit: string;
  branch: string | null;
}

/**
 * Resolve the recorded revision (preferred) or the recorded branch into a commit. A recorded
 * revision that no longer exists is refused instead of falling back to something else.
 */
async function resolveSource(
  git: GitOps,
  repository: RepositoryRecord,
  revision: string | null,
  branch: string | null,
  refuse: (code: RestoreRefusalCode, reason: string, recoverable: boolean) => RestoreRefusal,
): Promise<RestoreSource | { refusal: RestoreRefusal }> {
  const tip =
    branch === null
      ? null
      : await resolveCommit(git, repository.primaryPath, `refs/heads/${branch}`);
  if (revision !== null) {
    const commit = await resolveCommit(git, repository.primaryPath, revision);
    if (commit === null) {
      return {
        refusal: refuse(
          "revision-missing",
          `the recorded recovery revision ${revision} of this workspace no longer exists in ${repository.commonDir}`,
          false,
        ),
      };
    }
    if (branch !== null && tip !== null) {
      const contained = await isAncestor(
        git,
        repository.primaryPath,
        commit,
        `refs/heads/${branch}`,
      );
      if (!contained) {
        return {
          refusal: refuse(
            "unknown-state",
            `the preserved branch ${branch} no longer contains the recorded recovery revision ${revision}`,
            true,
          ),
        };
      }
    }
    return { commit, branch };
  }
  if (branch === null || tip === null) {
    return {
      refusal: refuse(
        "revision-missing",
        `the recorded branch ${branch ?? "(none)"} no longer exists in ${repository.commonDir}`,
        false,
      ),
    };
  }
  return { commit: tip, branch };
}

type DirectoryState =
  | { kind: "absent" }
  | { kind: "own"; adminDir: string }
  | { kind: "foreign"; detail: string };

/**
 * Whether the recorded path is absent, holds this workspace's own worktree, or holds something
 * else. An unreadable or foreign directory is never touched.
 */
async function directoryState(
  git: GitOps,
  repository: RepositoryRecord,
  workspace: WorkspaceRecord,
): Promise<DirectoryState> {
  if (!(await pathExists(workspace.path))) return { kind: "absent" };
  const commonDir = await gitCommonDir(git, workspace.path);
  if (commonDir === null) {
    return { kind: "foreign", detail: `${workspace.path} is not a Git worktree` };
  }
  if ((await canonicalPath(commonDir)) !== (await canonicalPath(repository.commonDir))) {
    return { kind: "foreign", detail: `${workspace.path} belongs to another repository` };
  }
  const adminDir = await git.adminDir(workspace.path).catch(() => null);
  if (adminDir === null) {
    return { kind: "foreign", detail: `${workspace.path} is the primary checkout, not a worktree` };
  }
  const marker = await git.readIdentityMarker(adminDir).catch(() => null);
  if (marker !== null && marker !== workspace.id) {
    return { kind: "foreign", detail: `${workspace.path} carries the identity of ${marker}` };
  }
  if (
    workspace.gitAdminDir !== null &&
    (await canonicalPath(workspace.gitAdminDir)) !== (await canonicalPath(adminDir))
  ) {
    return {
      kind: "foreign",
      detail: `${workspace.path} holds a different worktree than the recorded ${workspace.gitAdminDir}`,
    };
  }
  return { kind: "own", adminDir };
}

/**
 * A directory that is reused must be clean, on the recorded branch and contain the recorded
 * revision: anything else is uncertain and is not restored over.
 */
async function reusableDirectoryRefusal(
  git: GitOps,
  workspace: WorkspaceRecord,
  source: RestoreSource,
): Promise<RestoreRefusal | null> {
  const base = {
    restored: false as const,
    continueElsewhere: null,
  };
  let facts: StatusFacts;
  try {
    facts = await git.statusFacts(workspace.path);
  } catch (error) {
    return {
      ...base,
      code: "unknown-state",
      reason: `the work state of ${workspace.path} cannot be read: ${errorMessage(error)}`,
      recoverable: true,
    };
  }
  if (facts.dirty || facts.untracked || facts.conflicted) {
    return {
      ...base,
      code: "uncommitted-work",
      reason: `${workspace.path} holds uncommitted work; it is never discarded by a restore`,
      recoverable: true,
    };
  }
  if (!(await isAncestor(git, workspace.path, source.commit, "HEAD"))) {
    return {
      ...base,
      code: "unknown-state",
      reason: `${workspace.path} does not contain the recorded recovery revision ${source.commit}`,
      recoverable: true,
    };
  }
  if (source.branch !== null) {
    const current = await currentBranch(git, workspace.path);
    if (current === null || current !== source.branch) {
      return {
        ...base,
        code: "unknown-state",
        reason: `${workspace.path} is checked out at ${current ?? "an unknown ref"}, not at the recorded branch ${source.branch}`,
        recoverable: true,
      };
    }
  }
  return null;
}

async function acquireRestoreLocks(
  input: RestoreArchivedWorkspaceInput,
  repository: RepositoryRecord,
): Promise<{ handles: LockHandle[] } | { refusal: string }> {
  const lockDir = input.lockDir ?? defaultStateDir();
  const handles: LockHandle[] = [];
  try {
    handles.push(acquireParentLock(lockDir, input.workspaceId));
    handles.push(acquireRepoLock(lockDir, repository.id));
    return { handles };
  } catch (error) {
    for (const handle of [...handles].reverse()) handle.release();
    return { refusal: `the workspace or repository is locked: ${errorMessage(error)}` };
  }
}

/**
 * A live or unverifiable lease owner means the workspace is still in use —
 * except a live lease the caller proves it holds by session id AND generation,
 * which proves no other writer can take the workspace while the caller restores it.
 * A session-id-only match never exempts: another live process can carry the same id.
 */
function leaseRefusal(
  registry: Registry,
  workspaceId: WorkspaceId,
  ownLease?: OwnLeaseProof,
): string | null {
  let lease: ReturnType<typeof getLease>;
  try {
    lease = getLease(workspaceId, { dbPath: registry.dbPath });
  } catch (error) {
    return `the lease state of workspace ${workspaceId} is unknown: ${errorMessage(error)}`;
  }
  if (lease === null) return null;
  const alive = isOwnerAlive({ pid: lease.ownerPid, startMarker: lease.ownerStartMarker });
  if (alive) {
    if (
      ownLease !== undefined &&
      lease.ownerSessionId === ownLease.sessionId &&
      lease.generation === ownLease.generation
    ) {
      return null;
    }
    return `workspace ${workspaceId} is leased by session ${lease.ownerSessionId} (pid ${lease.ownerPid})`;
  }
  if (lease.ownerPid > 0 && isProcessAlive(lease.ownerPid)) {
    return `the owner of the lease of workspace ${workspaceId} (pid ${lease.ownerPid}) cannot be verified`;
  }
  return null;
}

function lastTombstone(
  registry: Registry,
  workspaceId: WorkspaceId,
): { recoveryRevision: string | null; branch: string | null } | null {
  const entry = registry.journal
    .list({ scope: workspaceScope(workspaceId), operation: "workspace_tombstone" })
    .at(-1);
  const payload = entry?.payload;
  if (payload === null || typeof payload !== "object") return null;
  const record = payload as { recoveryRevision?: unknown; branch?: unknown };
  return {
    recoveryRevision: typeof record.recoveryRevision === "string" ? record.recoveryRevision : null,
    branch: typeof record.branch === "string" ? record.branch : null,
  };
}

async function resolveRepositoryAt(git: GitOps, repoPath: string) {
  try {
    return await git.resolveRepository(repoPath);
  } catch {
    return null;
  }
}

async function resolveCommit(git: GitOps, cwd: string, revision: string): Promise<string | null> {
  const result = await git.runGit(
    cwd,
    ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`],
    {
      allowFailure: true,
    },
  );
  const value = result.stdout.trim();
  return result.code === 0 && value !== "" ? value : null;
}

async function isAncestor(
  git: GitOps,
  cwd: string,
  ancestor: string,
  ref: string,
): Promise<boolean> {
  const result = await git.runGit(cwd, ["merge-base", "--is-ancestor", ancestor, ref], {
    allowFailure: true,
  });
  return result.code === 0;
}

async function currentBranch(git: GitOps, cwd: string): Promise<string | null> {
  const result = await git.runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFailure: true,
  });
  const value = result.stdout.trim();
  if (result.code !== 0 || value === "" || value === "HEAD") return null;
  return value;
}

async function gitCommonDir(git: GitOps, cwd: string): Promise<string | null> {
  const result = await git.runGit(cwd, ["rev-parse", "--git-common-dir"], { allowFailure: true });
  const value = result.stdout.trim();
  if (result.code !== 0 || value === "") return null;
  return isAbsolute(value) ? value : resolve(cwd, value);
}
