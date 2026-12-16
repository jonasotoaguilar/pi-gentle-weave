/**
 * Removal of one finished child workspace (worker or verify).
 *
 * A child worktree is dirty by construction: the agent edits it and nothing is ever committed on
 * its behalf, so the plain `removeWorkspace` flow refuses it. This module removes it only when two
 * preconditions hold, and fails closed with a readable reason otherwise:
 *
 * 1. the child's current content equals the retained changeset (no edit newer than the capture),
 *    so removing the directory loses nothing that is not recoverable;
 * 2. no live lease and no queued/running delegation owns the child, so nothing is mid-flight.
 *
 * The removal reuses the existing primitives (`discardWorktreeState`, `GitOps.removeWorktree`),
 * journals the operation, writes the same tombstone the removal flow writes, retires the record to
 * `archived` and deletes the child's private snapshot ref. It never force-removes an unknown
 * worktree, never removes an arbitrary directory and never prunes the worktree list.
 */

import { buildWorktreeTree } from "../git/internal.ts";
import type {
  RepositoryRecord,
  SessionAssociation,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import { leaseBlocker } from "./blockers.ts";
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
import type { DiscardedState, LifecycleContext, TombstoneRecord } from "./types.ts";
import { collectWorkState, discardWorktreeState, type WorkState } from "./workstate.ts";

export interface RemoveChildWorkspaceOptions extends LifecycleContext {
  workspaceId: WorkspaceId;
  /**
   * Tree hash the child's content must equal: the retained changeset's result tree. Defaults to
   * the tree of the child's `HEAD`, which is the base snapshot, so a child that made no edit at
   * all can still be removed.
   */
  expectedTreeHash?: string | null;
  reason?: string | null;
  /** Force removal: discard dirty/candidate state even with live delegation/lease blockers. */
  force?: boolean;
  /** Explicit discard acknowledgement (combined with acknowledgeUniqueCommits means force). */
  discardDirty?: boolean;
  /** Explicit unique-commit acknowledgement (combined with discardDirty means force). */
  acknowledgeUniqueCommits?: boolean;
}

export interface ChildRemovalResult {
  workspace: WorkspaceRecord;
  /** Removed directory, or null when it was already absent. */
  removedPath: string | null;
  /** Worktree state that went away with the directory, captured by the retained changeset. */
  discarded: DiscardedState | null;
  tombstoneJournalId: number;
  journalId: number;
  /** The child's private snapshot ref and whether this call deleted it. */
  snapshotRef: { name: string; deleted: boolean };
}

/** The private ref `createChildWorkspace` pins the child's base snapshot on. */
export function childSnapshotRef(workspaceId: WorkspaceId): string {
  return `refs/pi-workspaces/snapshots/${workspaceId}`;
}

/** Mark every still-open retained integration of a force-removed child as discarded. */
export function discardOutstandingIntegrations(
  registry: LifecycleContext["registry"],
  workspaceId: WorkspaceId,
): void {
  const open = new Set(["pending", "integrating", "conflict", "failed"]);
  for (const integration of registry.integrations.listForWorkspace(workspaceId)) {
    if (!open.has(integration.status)) continue;
    registry.integrations.setStatus(integration.id, "discarded");
    if (integration.delegationId !== null) {
      const delegation = registry.delegations.get(integration.delegationId);
      if (delegation !== null && open.has(delegation.integrationStatus)) {
        registry.delegations.setIntegrationStatus(delegation.id, "discarded");
      }
    }
  }
}

function associationsFor(env: LifecycleEnv, workspaceId: WorkspaceId): SessionAssociation[] {
  return env.registry.associations.listForWorkspace(workspaceId);
}

/** Persist the tombstone with the same shape the workspace removal flow records. */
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

/** A delegation that is still executing owns its child and keeps the directory. */
function liveDelegationBlockers(env: LifecycleEnv, workspaceId: WorkspaceId): WorkspaceBlocker[] {
  const live = env.registry.delegations
    .list({ childWorkspaceId: workspaceId })
    .filter(
      (delegation) =>
        delegation.executionStatus === "queued" || delegation.executionStatus === "running",
    );
  if (live.length === 0) return [];
  return [
    {
      code: "active-delegation",
      detail: `${live.length} delegation(s) still execute in this child workspace`,
    },
  ];
}

/**
 * Whether the child's content still equals the tree that was retained. A capture that cannot run
 * (unsupported content) is a closed door as well: the content was never proven recoverable.
 */
async function currentTreeBlockers(
  workspace: WorkspaceRecord,
  expectedTreeHash: string | null,
): Promise<WorkspaceBlocker[]> {
  let currentTreeHash: string;
  try {
    currentTreeHash = (await buildWorktreeTree(workspace.path)).treeHash;
  } catch (error) {
    return [{ code: "unknown-work-state", detail: errorMessage(error) }];
  }
  if (expectedTreeHash !== null && currentTreeHash === expectedTreeHash) return [];
  return [
    {
      code: "child-changed",
      detail:
        expectedTreeHash === null
          ? `the child content (${currentTreeHash}) was never retained`
          : `the child content (${currentTreeHash}) no longer equals the retained changeset (${expectedTreeHash})`,
    },
  ];
}

async function expectedTreeFor(
  env: LifecycleEnv,
  workspace: WorkspaceRecord,
  explicit: string | null,
): Promise<string | null> {
  if (explicit !== null) return explicit;
  const revision = await headRevision(env.git, workspace.path);
  if (revision === null) return null;
  const result = await env.git.runGit(
    workspace.path,
    ["rev-parse", "--verify", `${revision}^{tree}`],
    { allowFailure: true },
  );
  const tree = result.stdout.trim();
  return result.code === 0 && tree !== "" ? tree : null;
}

/** Remove the child's private base snapshot ref; a missing ref is already the desired state. */
async function deleteSnapshotRef(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  name: string,
): Promise<{ name: string; deleted: boolean }> {
  const result = await env.git.runGit(repository.primaryPath, ["update-ref", "-d", name], {
    allowFailure: true,
  });
  return { name, deleted: result.code === 0 };
}

/**
 * Remove one finished worker or verify child workspace.
 *
 * Locks are taken on the parent the child was born from (its safe boundary) and on the repository,
 * so no creation or integration of this parent runs concurrently. Every precondition is checked
 * before anything is mutated.
 */
export async function removeChildWorkspace(
  options: RemoveChildWorkspaceOptions,
): Promise<ChildRemovalResult> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  if (workspace.kind === "root") {
    throw new LifecycleError(
      `removeChildWorkspace removes only worker or verify child workspaces: ${workspace.id} is a root workspace`,
    );
  }
  const parentWorkspaceId = workspace.parentWorkspaceId;
  if (parentWorkspaceId === null) {
    throw new LifecycleError(`the child workspace has no parent: ${workspace.id}`);
  }
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, parentWorkspaceId, repository.id);
  try {
    return await removeChildWorkspaceLocked(env, repository, workspace, options);
  } finally {
    releaseAll(locks);
  }
}

/**
 * Remove a child while the caller already holds the parent and repository locks. Used both by the
 * public child removal and by force-closing a root workspace that cascades its children.
 */
export async function removeChildWorkspaceLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  workspace: WorkspaceRecord,
  options: Omit<RemoveChildWorkspaceOptions, keyof LifecycleContext>,
): Promise<ChildRemovalResult> {
  const started = env.now();
  const force =
    options.force === true ||
    (options.discardDirty === true && options.acknowledgeUniqueCommits === true);
  const primaryPath = await canonicalPath(repository.primaryPath);
  const workspacePath = await canonicalPath(workspace.path);
  if (workspacePath === primaryPath) {
    throw new LifecycleError(`the primary checkout is never removed: ${workspace.path}`);
  }

  const present = await pathExists(workspace.path);
  if (!force) {
    const blockers: WorkspaceBlocker[] = [];
    const lease = leaseBlocker(env, workspace.id);
    if (lease !== null) blockers.push(lease);
    blockers.push(...liveDelegationBlockers(env, workspace.id));
    if (blockers.length > 0) throw new WorkspaceBlockedError(workspace.id, blockers);
  }

  let state: WorkState | null = null;
  if (present) {
    if (!force) {
      const expected = await expectedTreeFor(env, workspace, options.expectedTreeHash ?? null);
      const changed = await currentTreeBlockers(workspace, expected);
      if (changed.length > 0) throw new WorkspaceBlockedError(workspace.id, changed);
    }
    state = await collectWorkState(env.git, workspace.path, workspace.baseRevision);
  }

  const snapshotRef = childSnapshotRef(workspace.id);
  const journalId = env.registry.journal.start(
    workspaceScope(workspace.id),
    "workspace_child_remove",
    {
      workspaceId: workspace.id,
      parentWorkspaceId: workspace.parentWorkspaceId,
      path: workspace.path,
      snapshotRef,
      expectedTreeHash: options.expectedTreeHash ?? null,
      reason: options.reason ?? null,
    },
  );
  try {
    const revision = present
      ? ((await headRevision(env.git, workspace.path)) ?? workspace.recoveryRevision)
      : workspace.recoveryRevision;
    const discarded: DiscardedState | null =
      state !== null &&
      (state.dirty ||
        state.untracked ||
        state.conflicted ||
        state.uniqueCommits !== 0 ||
        state.notBackedUp.length > 0)
        ? {
            dirty: state.dirty,
            untracked: state.untracked,
            conflicted: state.conflicted,
            paths: state.paths,
            notBackedUp: state.notBackedUp,
            uniqueCommits: Math.max(state.uniqueCommits, 0),
          }
        : null;

    // The tombstone is durable before the directory is touched.
    const tombstoneJournalId = recordTombstone(
      env,
      workspace,
      options.reason ?? "removed",
      discarded,
      revision,
    );
    if (revision !== workspace.recoveryRevision) {
      env.registry.workspaces.setRecoveryRevision(workspace.id, revision);
    }

    let removedPath: string | null = null;
    if (present) {
      if (state !== null) await discardWorktreeState(env.git, workspace.path, state);
      // Force removes any remaining ignored/candidate files; the worktree list is never pruned.
      await env.git.removeWorktree(
        repository.primaryPath,
        workspace.path,
        force ? { force: true } : undefined,
      );
      removedPath = workspace.path;
    }
    const deletedRef = await deleteSnapshotRef(env, repository, snapshotRef);
    discardOutstandingIntegrations(env.registry, workspace.id);
    env.registry.workspaces.setClosed(workspace.id, true);
    const archived = env.registry.workspaces.setLifecycle(workspace.id, "archived");
    env.registry.journal.complete(journalId, {
      workspaceId: workspace.id,
      path: workspace.path,
      removedPath,
      snapshotRef: deletedRef,
      discarded,
    });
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
      removedPath,
      discarded,
      tombstoneJournalId,
      journalId,
      snapshotRef: deletedRef,
    };
  } catch (error) {
    env.registry.journal.fail(journalId, {
      workspaceId: workspace.id,
      path: workspace.path,
      error: errorMessage(error),
    });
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
