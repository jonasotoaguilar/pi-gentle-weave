/**
 * Scoped cleanup execution (PRD 4.5.1).
 *
 * Every delegated worktree is revalidated immediately before it goes, locked only around its own
 * operation, journalled independently and removed through the lifecycle removal path (no force,
 * no recursive deletion). Workspaces a person created, sessions, branches, user work and recovery
 * data are never touched, results are reported per worktree, and a partial failure is retryable
 * without duplicate deletion.
 */

import { removeChildWorkspace } from "../lifecycle/index.ts";
import type { LockHandle } from "../registry/index.ts";
import type { RepositoryId, WorkspaceId } from "../types.ts";
import { type ChildPlan, childPlans } from "./children.ts";
import { type CleanupContext, type CleanupEnv, cleanupEnv, errorMessage } from "./env.ts";
import type { CleanupPreview } from "./preview.ts";

export interface ExecuteCleanupInput extends CleanupContext {
  plan: CleanupPreview;
  /** Cancellation between candidates; never checked while a candidate operation runs. */
  cancel?: AbortSignal;
  /** Workspace bound to the current session; never a candidate. */
  currentWorkspaceId?: WorkspaceId | null;
}

export interface CleanupSkip {
  repositoryId: RepositoryId;
  workspaceId: WorkspaceId;
  reason: string;
}

export interface CleanupSummary {
  /** Worker and verify worktrees the cascade removed; always a subset of the previewed plan. */
  removedSubagents: WorkspaceId[];
  skipped: CleanupSkip[];
  failed: CleanupSkip[];
  cancelled: boolean;
}

export async function executeCleanup(input: ExecuteCleanupInput): Promise<CleanupSummary> {
  const env = cleanupEnv(input);
  const summary: CleanupSummary = {
    removedSubagents: [],
    skipped: [],
    failed: [],
    cancelled: false,
  };
  for (const group of input.plan.groups) {
    await runChildren(env, input, group.repositoryId, group.children, summary);
  }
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
