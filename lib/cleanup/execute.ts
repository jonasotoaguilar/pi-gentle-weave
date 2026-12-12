/**
 * Scoped cleanup execution (PRD 4.5.1).
 *
 * Every candidate is revalidated immediately before acting, locked only around its own operation,
 * journalled independently and removed through the normal lifecycle removal path (no force, no
 * recursive deletion). Sessions, branches, user work and recovery data are never deleted, results
 * are reported per candidate, and a partial failure is retryable without duplicate deletion.
 */

import {
  type ArchiveOptions,
  archiveWorkspace,
  type RemovalResult,
  type RemoveOptions,
  removeChildWorkspace,
  removeWorkspace,
} from "../lifecycle/index.ts";
import type { LockHandle } from "../registry/index.ts";
import type { RepositoryId, SessionId, WorkspaceId } from "../types.ts";
import { type ChildPlan, childPlans } from "./children.ts";
import { type CleanupContext, type CleanupEnv, cleanupEnv, errorMessage } from "./env.ts";
import { type CleanupPreview, type CleanupWorkspacePlan, workspacePlan } from "./preview.ts";

/** The lifecycle removal path; overridable by adapters and tests. */
export interface CleanupRemoval {
  remove(options: RemoveOptions): Promise<RemovalResult>;
  archive(options: ArchiveOptions): Promise<unknown>;
}

export interface ExecuteCleanupInput extends CleanupContext {
  plan: CleanupPreview;
  /** Cancellation between candidates; never checked while a candidate operation runs. */
  cancel?: AbortSignal;
  /** Workspace bound to the current session; never a candidate. */
  currentWorkspaceId?: WorkspaceId | null;
  removal?: Partial<CleanupRemoval>;
}

export interface CleanupSkip {
  repositoryId: RepositoryId;
  workspaceId: WorkspaceId;
  reason: string;
}

export interface CleanupSummary {
  removed: WorkspaceId[];
  /** Worker and verify worktrees the cascade removed; always a subset of the previewed plan. */
  removedSubagents: WorkspaceId[];
  archived: WorkspaceId[];
  skipped: CleanupSkip[];
  failed: CleanupSkip[];
  /** Conversations whose associations were preserved by the archive. */
  preservedSessions: number;
  /** Cleanup never deletes session files. */
  sessionDeletions: number;
  cancelled: boolean;
}

export async function executeCleanup(input: ExecuteCleanupInput): Promise<CleanupSummary> {
  const env = cleanupEnv(input);
  const removal: CleanupRemoval = {
    remove: removeWorkspace,
    archive: archiveWorkspace,
    ...(input.removal ?? {}),
  };
  const summary: CleanupSummary = {
    removed: [],
    removedSubagents: [],
    archived: [],
    skipped: [],
    failed: [],
    preservedSessions: 0,
    sessionDeletions: 0,
    cancelled: false,
  };
  const preserved = new Set<SessionId>();

  for (const group of input.plan.groups) {
    // The cascade runs before the parents: a parent that waits for its children finds them gone,
    // and a child that stopped being removable stops exactly its own removal.
    await runChildren(env, input, group.repositoryId, group.children, summary);
    for (const candidate of group.workspaces) {
      if (candidate.action === "none") continue;
      if (input.cancel?.aborted === true) {
        summary.cancelled = true;
        summary.preservedSessions = preserved.size;
        return summary;
      }
      await runCandidate(env, input, group.repositoryId, candidate, removal, summary, preserved);
    }
  }

  summary.preservedSessions = preserved.size;
  return summary;
}

/**
 * Remove the planned child worktrees of one repository, revalidating each one immediately before it
 * goes. The lifecycle removal path verifies the child's tree against its retained changeset, so a
 * child that changed after the preview is refused instead of deleted.
 */
async function runChildren(
  env: CleanupEnv,
  input: ExecuteCleanupInput,
  repositoryId: RepositoryId,
  planned: readonly ChildPlan[],
  summary: CleanupSummary,
): Promise<void> {
  const removable = planned.filter((plan) => plan.removable);
  if (removable.length === 0) return;

  for (const child of removable) {
    if (input.cancel?.aborted === true) {
      summary.cancelled = true;
      return;
    }
    // Revalidate: a lease taken, an agent resumed or a decision undone since the preview fails
    // closed for this child alone.
    const fresh = (
      await childPlans({
        registry: env.registry,
        repositoryId,
        currentWorkspaceId: input.currentWorkspaceId ?? null,
        counted: null,
      })
    ).find((plan) => plan.workspaceId === child.workspaceId);
    if (fresh === undefined) {
      summary.skipped.push({
        repositoryId,
        workspaceId: child.workspaceId,
        reason: "the child worktree is no longer registered",
      });
      continue;
    }
    if (!fresh.removable) {
      summary.skipped.push({
        repositoryId,
        workspaceId: child.workspaceId,
        reason: `state changed since the preview: ${fresh.reasons.join(", ")}`,
      });
      continue;
    }

    let lock: LockHandle | null = null;
    try {
      lock = env.workspaceLock(child.workspaceId);
      const journalId = env.registry.journal.start(`repo:${repositoryId}`, "subagent_cleanup", {
        workspaceId: child.workspaceId,
        path: child.path,
        role: child.role,
      });
      await removeChildWorkspace({
        registry: env.registry,
        config: env.config,
        lockDir: env.lockDir,
        workspaceId: child.workspaceId,
        reason: "cleanup removed this subagent worktree",
      });
      env.registry.journal.complete(journalId, { path: child.path });
      summary.removedSubagents.push(child.workspaceId);
    } catch (error) {
      summary.failed.push({
        repositoryId,
        workspaceId: child.workspaceId,
        reason: errorMessage(error),
      });
    } finally {
      lock?.release();
    }
  }
}

async function runCandidate(
  env: CleanupEnv,
  input: ExecuteCleanupInput,
  repositoryId: RepositoryId,
  candidate: CleanupWorkspacePlan,
  removal: CleanupRemoval,
  summary: CleanupSummary,
  preserved: Set<SessionId>,
): Promise<void> {
  const skip = (reason: string): void => {
    summary.skipped.push({ repositoryId, workspaceId: candidate.id, reason });
  };

  const workspace = env.registry.workspaces.get(candidate.id);
  if (workspace === null) {
    skip("the workspace is no longer registered");
    return;
  }
  if (workspace.repositoryId !== repositoryId) {
    skip("the workspace moved to another repository since the preview");
    return;
  }

  // Revalidate immediately before acting: unknown or changed state fails closed.
  const fresh = await workspacePlan(env, workspace, input.currentWorkspaceId ?? null, null);
  if (!fresh.eligible) {
    skip(`state changed since the preview: ${fresh.reasons.join(", ")}`);
    return;
  }
  if (fresh.action !== candidate.action) {
    skip(`state changed since the preview: the action is now ${fresh.action}`);
    return;
  }
  if (fresh.path !== candidate.path) {
    skip(`state changed since the preview: the workspace path is now ${fresh.path}`);
    return;
  }

  const journalId = env.registry.journal.start(
    `repo:${workspace.repositoryId}`,
    "workspace_cleanup",
    { workspaceId: workspace.id, action: fresh.action, path: workspace.path },
  );
  const sessionIds = new Set(
    env.registry.associations
      .listForWorkspace(workspace.id)
      .map((association) => association.sessionId),
  );

  let locks: LockHandle[] = [];
  try {
    locks = acquireCandidateLocks(env, workspace.repositoryId, workspace.id);
    if (fresh.action === "archive") {
      await removal.archive(lifecycleOptions(input, workspace.id));
    } else {
      await removal.remove(lifecycleOptions(input, workspace.id));
    }
  } catch (error) {
    const reason = errorMessage(error);
    env.registry.journal.fail(journalId, {
      workspaceId: workspace.id,
      action: fresh.action,
      error: reason,
    });
    summary.failed.push({ repositoryId, workspaceId: workspace.id, reason });
    return;
  } finally {
    for (const handle of [...locks].reverse()) handle.release();
  }

  if (fresh.action === "archive") summary.archived.push(workspace.id);
  else summary.removed.push(workspace.id);
  for (const sessionId of sessionIds) preserved.add(sessionId);
  env.registry.journal.complete(journalId, { workspaceId: workspace.id, action: fresh.action });
}

function acquireCandidateLocks(
  env: CleanupEnv,
  repositoryId: RepositoryId,
  workspaceId: WorkspaceId,
): LockHandle[] {
  const repositoryLock = env.repoLock(repositoryId);
  try {
    return [repositoryLock, env.workspaceLock(workspaceId)];
  } catch (error) {
    repositoryLock.release();
    throw error;
  }
}

function lifecycleOptions(
  input: ExecuteCleanupInput,
  workspaceId: WorkspaceId,
): RemoveOptions & ArchiveOptions {
  const options: RemoveOptions & ArchiveOptions = {
    workspaceId,
    registry: input.registry,
    config: input.config,
  };
  if (input.lockDir !== undefined) options.lockDir = input.lockDir;
  return options;
}
