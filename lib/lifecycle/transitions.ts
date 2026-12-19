import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolveWorkspaceName } from "../naming/index.ts";
import type { Lifecycle, RepositoryRecord, WorkspaceRecord } from "../types.ts";
import { structuralBlockers } from "./blockers.ts";
import {
  acquireLocks,
  canonicalPath,
  errorMessage,
  type LifecycleEnv,
  lifecycleEnv,
  pathExists,
  releaseAll,
  requireRepository,
  requireWorkspace,
  resolveRecordRepository,
  workspaceScope,
} from "./env.ts";
import { LifecycleError, WorkspaceBlockedError } from "./errors.ts";
import { ensureSharedOdd } from "./odd-shared.ts";
import type {
  ApplyPendingMovesResult,
  PendingMoveOutcome,
  ReconcileOptions,
  RelocateOptions,
  RelocationResult,
  RenameOptions,
  WorkspaceOptions,
} from "./types.ts";

/** Suspend a managed root workspace: files, sessions, branch and identity are preserved. */
export async function suspendWorkspace(options: WorkspaceOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  if (workspace.kind !== "root") {
    throw new LifecycleError(`only root workspaces can be suspended: ${workspace.id}`);
  }
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    if (workspace.lifecycle === "suspended") return workspace;
    if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
      throw new LifecycleError(
        `cannot suspend a ${workspace.lifecycle} workspace: ${workspace.id}`,
      );
    }
    const blockers = structuralBlockers(env, workspace);
    if (blockers.length > 0) throw new WorkspaceBlockedError(workspace.id, blockers);
    const journalId = env.registry.journal.start(
      workspaceScope(workspace.id),
      "workspace_suspend",
      {
        workspaceId: workspace.id,
      },
    );
    const suspended = env.registry.workspaces.setLifecycle(workspace.id, "suspended");
    env.registry.journal.complete(journalId, { lifecycle: "suspended" });
    return suspended;
  } finally {
    releaseAll(locks);
  }
}

/** Reactivate a suspended workspace, restoring the lifecycle its provenance implies. */
export async function resumeWorkspace(options: WorkspaceOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    if (workspace.lifecycle === "active" || workspace.lifecycle === "provisional") return workspace;
    if (workspace.lifecycle !== "suspended") {
      throw new LifecycleError(`cannot resume a ${workspace.lifecycle} workspace: ${workspace.id}`);
    }
    const journalId = env.registry.journal.start(workspaceScope(workspace.id), "workspace_resume", {
      workspaceId: workspace.id,
    });
    const resumed = env.registry.workspaces.setLifecycle(workspace.id, resumedLifecycle(workspace));
    env.registry.journal.complete(journalId, { lifecycle: resumed.lifecycle });
    return resumed;
  } finally {
    releaseAll(locks);
  }
}

function resumedLifecycle(_workspace: WorkspaceRecord): Lifecycle {
  // A resumed workspace is active: provisional is only the state of a delegated child.
  return "active";
}

/** Rename the display name immediately; the physical relocation is deferred to `relocate`. */
export async function renameWorkspace(options: RenameOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  const repository = requireRepository(env, workspace.repositoryId);
  const name = resolveWorkspaceName({ manualName: options.displayName }).name;
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    if (workspace.displayName === name && workspace.namingSource === "manual") return workspace;
    const journalId = env.registry.journal.start(workspaceScope(workspace.id), "workspace_rename", {
      workspaceId: workspace.id,
      from: workspace.displayName,
      to: name,
    });
    const renamed = env.registry.workspaces.rename(workspace.id, name, "manual");
    env.registry.journal.complete(journalId, { displayName: name });
    return renamed;
  } finally {
    releaseAll(locks);
  }
}

/**
 * Physically relocate a workspace with `git worktree move` and rename its local branch when
 * requested and safe. With `relocation.deferred` enabled (the default) the display name changes
 * immediately and only the intent is recorded, so the move waits for a safe boundary; with it
 * disabled the move happens at once. When the move is unsupported or unsafe the path stays and the
 * intent is exposed as `pendingMove`. An interrupted move is compensated back to the original path.
 */
export async function relocateWorkspace(options: RelocateOptions): Promise<RelocationResult> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    return await relocateLocked(env, repository, workspace, options, false);
  } finally {
    releaseAll(locks);
  }
}

/**
 * Apply the physical moves recorded as `pendingMove` whose prerequisites hold now.
 *
 * Safe to run at every startup: prerequisites are re-checked per workspace (no lease, no active
 * child, no pending integration, no unresolved reconciliation, a supported move, a free
 * destination), every applied move is journalled by the relocation itself, and a workspace whose
 * prerequisites still fail keeps its `pendingMove` untouched instead of being moved unsafely.
 *
 * Only the repository lock is held: every mutating operation holds that same lock, so exclusion
 * holds without inverting the parent-then-repository lock order the single-workspace operations use.
 */
export async function applyPendingMoves(
  options: ReconcileOptions,
): Promise<ApplyPendingMovesResult> {
  const env = lifecycleEnv(options);
  const repository = await resolveRecordRepository(env, options.repoPath);
  // Only the repository lock is taken here: the per-parent lock is deliberately not acquired so a
  // batch cannot invert the parent-then-repository lock order every other operation uses.
  const locks = acquireLocks(env, null, repository.id);
  try {
    return await applyPendingMovesLocked(env, repository);
  } finally {
    releaseAll(locks);
  }
}

/** `applyPendingMoves` for a caller that already holds the repository lock (reconciliation). */
export async function applyPendingMovesLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
): Promise<ApplyPendingMovesResult> {
  const result: ApplyPendingMovesResult = { repositoryId: repository.id, applied: [], refused: [] };
  for (const workspace of env.registry.workspaces.list({ repositoryId: repository.id })) {
    const pendingMove = workspace.pendingMove;
    if (pendingMove === null) continue;
    try {
      const relocation = await relocateLocked(
        env,
        repository,
        workspace,
        { toPath: pendingMove.toPath, toBranch: pendingMove.toBranch },
        true,
      );
      const outcome: PendingMoveOutcome = {
        workspaceId: workspace.id,
        path: relocation.workspace.path,
        previousPath: relocation.previousPath,
        pendingMove: relocation.pendingMove,
        reason: relocation.reason,
        blockers: [],
      };
      if (relocation.relocated) result.applied.push(outcome);
      else result.refused.push(outcome);
    } catch (error) {
      if (!(error instanceof WorkspaceBlockedError)) throw error;
      result.refused.push({
        workspaceId: workspace.id,
        path: workspace.path,
        previousPath: workspace.path,
        pendingMove,
        reason: error.message,
        blockers: error.blockers.map((blocker) => blocker.code),
      });
    }
  }
  return result;
}

/** The physical part of a relocation: where to move, and the branch to rename to. */
interface RelocationTarget {
  toPath: string;
  toBranch?: string | null;
}

async function relocateLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  workspace: WorkspaceRecord,
  options: RelocationTarget,
  /** Applying an already recorded move: `relocation.deferred` no longer defers it. */
  recorded: boolean,
): Promise<RelocationResult> {
  const started = env.now();
  const toBranch = options.toBranch ?? null;
  const blockers = structuralBlockers(env, workspace, { ignorePendingMove: true });
  if (blockers.length > 0) throw new WorkspaceBlockedError(workspace.id, blockers);

  const absoluteTarget = resolve(options.toPath);
  await mkdir(dirname(absoluteTarget), { recursive: true });
  const target = await canonicalPath(absoluteTarget);

  if (target === (await canonicalPath(workspace.path))) {
    return {
      workspace,
      relocated: true,
      previousPath: workspace.path,
      pendingMove: workspace.pendingMove,
      reason: null,
    };
  }

  if (
    workspace.kind === "root" &&
    workspace.branch !== null &&
    toBranch !== null &&
    (await isBranchPublished(env, repository, workspace.branch))
  ) {
    throw new WorkspaceBlockedError(workspace.id, [
      {
        code: "published-branch",
        detail: `branch ${workspace.branch} is published and is never renamed automatically`,
      },
    ]);
  }

  const reasons: string[] = [];
  if (workspace.kind !== "root") reasons.push("only root workspaces can be relocated");
  if (workspace.creationState !== "created") reasons.push("the workspace was not fully created");
  if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
    reasons.push(`the workspace is ${workspace.lifecycle}`);
  }
  if (workspace.gitAdminDir === null) {
    reasons.push("git worktree move is unsupported: no administrative directory");
  }
  if (!(await pathExists(workspace.path))) reasons.push("the workspace directory is missing");
  if (await pathExists(target)) reasons.push("the destination already exists");

  if (reasons.length > 0) {
    return deferRelocation(env, workspace, target, toBranch, reasons.join("; "), {
      journal: !recorded,
      started,
    });
  }

  // Deferred relocation is the documented default: the physical move waits for a safe boundary.
  if (!recorded && env.config.relocation.deferred) {
    return deferRelocation(
      env,
      workspace,
      target,
      toBranch,
      "relocation.deferred is enabled; the move waits for a safe boundary",
      { journal: true, started },
    );
  }

  const journalId = env.registry.journal.start(workspaceScope(workspace.id), "workspace_relocate", {
    workspaceId: workspace.id,
    fromPath: workspace.path,
    toPath: target,
    toBranch,
  });
  try {
    await env.git.moveWorktree(repository.primaryPath, workspace.path, target);
    if (workspace.branch !== null && toBranch !== null) {
      await env.git.runGit(target, ["branch", "-m", toBranch]);
    }
    const adminDir = await env.git.adminDir(target);
    if (adminDir === null) {
      throw new LifecycleError(`the relocated worktree has no administrative directory: ${target}`);
    }
    const marker = await env.git.readIdentityMarker(adminDir);
    if (marker !== null && marker !== workspace.id) {
      throw new LifecycleError(`the relocated worktree holds another identity marker: ${marker}`);
    }
    // The shared `odd/tasks` symlink targets the primary by absolute path, so a move
    // keeps it valid; re-assert the layout anyway so a missing link is recreated at
    // the new path (and a versioned layout stays untouched).
    await ensureSharedOdd({
      primaryPath: repository.primaryPath,
      workspacePath: target,
      baseRevision: workspace.baseRevision ?? undefined,
      runGit: env.git.runGit,
    });
    env.registry.workspaces.updatePath(workspace.id, target, {
      branch: toBranch ?? workspace.branch,
    });
    const settled = env.registry.workspaces.setPendingMove(workspace.id, null);
    env.registry.journal.complete(journalId, {
      workspaceId: workspace.id,
      fromPath: workspace.path,
      toPath: target,
    });
    env.debug.log("relocate", {
      workspace: workspace.id,
      repository: repository.id,
      kind: workspace.kind,
      fromPath: workspace.path,
      toPath: target,
      branch: settled.branch,
      outcome: "moved",
      durationMs: env.now() - started,
    });
    return {
      workspace: settled,
      relocated: true,
      previousPath: workspace.path,
      pendingMove: null,
      reason: null,
    };
  } catch (error) {
    // Compensate a partially completed move; when even that fails reconciliation reports the move.
    await env.git
      .moveWorktree(repository.primaryPath, target, workspace.path)
      .catch(() => undefined);
    const restored = await pathExists(workspace.path);
    const pendingMove = restored ? { toPath: target, toBranch } : null;
    const record = env.registry.workspaces.setPendingMove(workspace.id, pendingMove);
    env.registry.journal.rollBack(journalId, { error: errorMessage(error), restored });
    env.debug.log("relocate", {
      workspace: workspace.id,
      repository: repository.id,
      kind: workspace.kind,
      fromPath: workspace.path,
      toPath: target,
      outcome: "rolled-back",
      durationMs: env.now() - started,
      reason: errorMessage(error),
    });
    return {
      workspace: record,
      relocated: false,
      previousPath: workspace.path,
      pendingMove,
      reason: errorMessage(error),
    };
  }
}

function deferRelocation(
  env: LifecycleEnv,
  workspace: WorkspaceRecord,
  toPath: string,
  toBranch: string | null,
  reason: string,
  options: { journal: boolean; started: number },
): RelocationResult {
  if (workspace.kind !== "root") {
    return {
      workspace,
      relocated: false,
      previousPath: workspace.path,
      pendingMove: workspace.pendingMove,
      reason,
    };
  }
  let record = workspace;
  if (options.journal) {
    const journalId = env.registry.journal.start(
      workspaceScope(workspace.id),
      "workspace_relocate",
      {
        workspaceId: workspace.id,
        toPath,
        toBranch,
        deferred: true,
        reason,
      },
    );
    record = env.registry.workspaces.setPendingMove(workspace.id, { toPath, toBranch });
    env.registry.journal.complete(journalId, { deferred: true, reason });
  }
  env.debug.log("pending-move", {
    workspace: workspace.id,
    repository: workspace.repositoryId,
    kind: workspace.kind,
    fromPath: workspace.path,
    toPath,
    branch: toBranch,
    outcome: options.journal ? "deferred" : "refused",
    durationMs: env.now() - options.started,
    reason,
  });
  return {
    workspace: record,
    relocated: false,
    previousPath: workspace.path,
    pendingMove: record.pendingMove,
    reason,
  };
}

async function isBranchPublished(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  branch: string,
): Promise<boolean> {
  const configured = await env.git.runGit(
    repository.primaryPath,
    ["config", "--get", `branch.${branch}.remote`],
    { allowFailure: true },
  );
  if (configured.code === 0 && configured.stdout.trim() !== "") return true;
  const refs = await env.git.runGit(
    repository.primaryPath,
    ["for-each-ref", "--format=%(refname)", `refs/remotes/*/${branch}`],
    { allowFailure: true },
  );
  return refs.code === 0 && refs.stdout.trim() !== "";
}
