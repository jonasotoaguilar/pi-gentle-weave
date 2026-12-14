import type {
  RepositoryRecord,
  SessionAssociation,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import { structuralBlockers } from "./blockers.ts";
import {
  acquireLocks,
  canonicalPath,
  errorMessage,
  headRevision,
  type LifecycleEnv,
  lifecycleEnv,
  pathExists,
  releaseAll,
  requireRepository,
  requireWorkspace,
  workspaceScope,
} from "./env.ts";
import { LifecycleError, WorkspaceBlockedError, type WorkspaceBlocker } from "./errors.ts";
import type {
  ArchiveOptions,
  DiscardedState,
  RemovalResult,
  RemoveOptions,
  TombstoneRecord,
} from "./types.ts";
import { collectWorkState, discardWorktreeState, type WorkState } from "./workstate.ts";

function associationsFor(env: LifecycleEnv, workspaceId: string): SessionAssociation[] {
  return env.registry.associations.listForWorkspace(workspaceId);
}

/**
 * Persist the registry tombstone (associations, base and recovery revision) before anything is
 * removed. The entry is completed immediately: it is recovery metadata, not an open operation.
 */
function recordTombstone(
  env: LifecycleEnv,
  workspace: WorkspaceRecord,
  reason: string | null,
  discarded: DiscardedState | null,
  recoveryRevision: string | null,
): number {
  const tombstone: TombstoneRecord = {
    workspaceId: workspace.id,
    repositoryId: workspace.repositoryId,
    kind: workspace.kind,
    provenance: workspace.provenance,
    lifecycle: workspace.lifecycle,
    displayName: workspace.displayName,
    namingSource: workspace.namingSource,
    path: workspace.path,
    previousPaths: workspace.previousPaths,
    branch: workspace.branch,
    baseRevision: workspace.baseRevision,
    recoveryRevision,
    primaryOdd: workspace.primaryOdd,
    associatedOdds: workspace.associatedOdds,
    activeOdd: workspace.activeOdd,
    associations: associationsFor(env, workspace.id),
    reason,
    discarded,
  };
  const journalId = env.registry.journal.start(
    workspaceScope(workspace.id),
    "workspace_tombstone",
    tombstone,
  );
  env.registry.journal.complete(journalId, tombstone);
  return journalId;
}

function existingTombstone(env: LifecycleEnv, workspaceId: string): number | null {
  const entries = env.registry.journal.list({
    scope: workspaceScope(workspaceId),
    operation: "workspace_tombstone",
  });
  return entries.at(-1)?.id ?? null;
}

/** Archive workspace metadata and history without touching the directory. */
export async function archiveWorkspace(options: ArchiveOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  if (workspace.kind !== "root") {
    throw new LifecycleError(`child workspaces are removed, not archived: ${workspace.id}`);
  }
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    if (workspace.lifecycle === "archived") return workspace;
    const blockers = structuralBlockers(env, workspace);
    if (blockers.length > 0) throw new WorkspaceBlockedError(workspace.id, blockers);

    const revision = (await headRevision(env.git, workspace.path)) ?? workspace.recoveryRevision;
    recordTombstone(env, workspace, options.reason ?? null, null, revision);
    if (revision !== workspace.recoveryRevision) {
      env.registry.workspaces.setRecoveryRevision(workspace.id, revision);
    }
    return env.registry.workspaces.setLifecycle(workspace.id, "archived");
  } finally {
    releaseAll(locks);
  }
}

/** The worktree is gone: its conversations belong to the project's primary checkout again. */
function releaseAssociations(env: LifecycleEnv, workspaceId: WorkspaceId): void {
  try {
    env.registry.associations.removeForWorkspace(workspaceId);
  } catch {
    // A failed cleanup of association rows must not undo a removal that already happened.
  }
}

/**
 * Guarded removal: block while safety preconditions fail, persist the tombstone, then remove the
 * worktree without `--force`. Sessions, branches and unpublished commits are never deleted.
 */
export async function removeWorkspace(options: RemoveOptions): Promise<RemovalResult> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    return await removeLocked(env, repository, workspace, options);
  } finally {
    releaseAll(locks);
  }
}

async function removeLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  workspace: WorkspaceRecord,
  options: RemoveOptions,
): Promise<RemovalResult> {
  const primaryPath = await canonicalPath(repository.primaryPath);
  const workspacePath = await canonicalPath(workspace.path);
  const started = env.now();
  if (workspacePath === primaryPath) {
    throw new WorkspaceBlockedError(workspace.id, [
      { code: "primary-checkout", detail: "the primary checkout is protected" },
    ]);
  }

  const associations = associationsFor(env, workspace.id);
  const blockers = structuralBlockers(env, workspace);
  if (blockers.length > 0) throw new WorkspaceBlockedError(workspace.id, blockers);

  if (!(await pathExists(workspace.path))) {
    // Nothing to remove: keep the tombstone current and retire the record.
    const tombstoneJournalId =
      existingTombstone(env, workspace.id) ??
      recordTombstone(env, workspace, "directory already absent", null, workspace.recoveryRevision);
    const archived = env.registry.workspaces.setLifecycle(workspace.id, "archived");
    releaseAssociations(env, workspace.id);
    return {
      workspace: archived,
      removedPath: null,
      discarded: null,
      tombstoneJournalId,
      associationsPreserved: associations.length,
      branch: workspace.branch,
    };
  }

  const worktrees = await env.git.listWorktrees(repository.primaryPath);
  const entry = worktrees.find(
    (candidate) => candidate.path === workspacePath || candidate.path === workspace.path,
  );
  if (entry === undefined || entry.path !== workspacePath) {
    throw new WorkspaceBlockedError(workspace.id, [
      {
        code: "unknown-worktree",
        detail: `${workspace.path} is not a registered worktree of this repository`,
      },
    ]);
  }

  let state: WorkState;
  try {
    state = await collectWorkState(env.git, workspace.path, workspace.baseRevision);
  } catch (error) {
    throw new WorkspaceBlockedError(workspace.id, [
      { code: "unknown-work-state", detail: errorMessage(error) },
    ]);
  }
  const dirty = state.dirty || state.untracked || state.conflicted;
  const stateBlockers = removalStateBlockers(state, dirty, options);
  if (stateBlockers.length > 0) throw new WorkspaceBlockedError(workspace.id, stateBlockers);

  const discarded: DiscardedState | null =
    dirty || state.uniqueCommits !== 0 || state.notBackedUp.length > 0
      ? {
          dirty: state.dirty,
          untracked: state.untracked,
          conflicted: state.conflicted,
          paths: state.paths,
          notBackedUp: state.notBackedUp,
          uniqueCommits: Math.max(state.uniqueCommits, 0),
        }
      : null;

  const journalId = env.registry.journal.start(workspaceScope(workspace.id), "workspace_remove", {
    workspaceId: workspace.id,
    path: workspace.path,
    branch: workspace.branch,
    discardDirty: options.discardDirty === true,
    acknowledgeUniqueCommits: options.acknowledgeUniqueCommits === true,
  });
  try {
    const revision = (await headRevision(env.git, workspace.path)) ?? workspace.recoveryRevision;
    // The tombstone is durable before the directory is touched.
    const tombstoneJournalId = recordTombstone(env, workspace, "removed", discarded, revision);
    if (revision !== workspace.recoveryRevision) {
      env.registry.workspaces.setRecoveryRevision(workspace.id, revision);
    }
    if (discarded !== null && (state.dirty || state.untracked || state.conflicted)) {
      await discardWorktreeState(env.git, workspace.path, state);
    }
    await env.git.removeWorktree(repository.primaryPath, workspace.path);
    const archived = env.registry.workspaces.setLifecycle(workspace.id, "archived");
    releaseAssociations(env, workspace.id);
    env.registry.journal.complete(journalId, { path: workspace.path, discarded });
    env.debug.log("remove", {
      workspace: workspace.id,
      repository: repository.id,
      kind: workspace.kind,
      path: workspace.path,
      branch: workspace.branch,
      outcome: "removed",
      durationMs: env.now() - started,
    });
    return {
      workspace: archived,
      removedPath: workspace.path,
      discarded,
      tombstoneJournalId,
      associationsPreserved: associations.length,
      branch: workspace.branch,
    };
  } catch (error) {
    env.registry.journal.fail(journalId, { path: workspace.path, error: errorMessage(error) });
    env.debug.log("remove", {
      workspace: workspace.id,
      repository: repository.id,
      kind: workspace.kind,
      path: workspace.path,
      outcome: "failed",
      durationMs: env.now() - started,
      reason: errorMessage(error),
    });
    throw error;
  }
}

function removalStateBlockers(
  state: WorkState,
  dirty: boolean,
  options: RemoveOptions,
): WorkspaceBlocker[] {
  const blockers: WorkspaceBlocker[] = [];
  if (dirty && options.discardDirty !== true) {
    blockers.push({
      code: "uncommitted-work",
      detail: `${state.paths.length} path(s) hold uncommitted state; discardDirty is required`,
    });
  }
  if (state.uniqueCommits !== 0 && options.acknowledgeUniqueCommits !== true) {
    blockers.push({
      code: "unique-commits",
      detail:
        state.uniqueCommits < 0
          ? "the unique commit state is unknown"
          : `${state.uniqueCommits} commit(s) are not integrated`,
    });
  }
  const artifacts = state.notBackedUp;
  if (artifacts.length > 0 && options.discardDirty !== true) {
    // Ignored local files are not backed up; removal never deletes them silently.
    blockers.push({
      code: "local-artifacts",
      detail: `${artifacts.length} ignored local file(s) are not backed up`,
    });
  }
  return blockers;
}
