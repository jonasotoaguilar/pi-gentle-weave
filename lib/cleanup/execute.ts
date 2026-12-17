/**
 * Scoped cleanup execution (PRD 4.5.1).
 *
 * Every delegated worktree is revalidated immediately before it goes, locked only around its own
 * operation, journalled independently and removed through the lifecycle removal path (no force,
 * no recursive deletion). Workspaces a person created, sessions, branches, user work and recovery
 * data are never touched, results are reported per worktree, and a partial failure is retryable
 * without duplicate deletion.
 */

import { removeChildWorkspace, removeWorkspace } from "../lifecycle/index.ts";
import type { LockHandle } from "../registry/index.ts";
import type { RepositoryId, WorkspaceId } from "../types.ts";
import { type ChildPlan, childPlans } from "./children.ts";
import { type CleanupContext, type CleanupEnv, cleanupEnv, errorMessage } from "./env.ts";
import type { CleanupPreview } from "./preview.ts";
import { type CleanupMode, workspacePlans } from "./workspaces.ts";

export interface ExecuteCleanupInput extends CleanupContext {
  plan: CleanupPreview;
  /** Same mode the preview was made with: `force` is the only one that discards changes. */
  mode?: CleanupMode | undefined;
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
  /** Managed root worktrees removed, always a subset of what the preview listed as removable. */
  removedWorkspaces: WorkspaceId[];
  /** Worker and verify worktrees the cascade removed; always a subset of the previewed plan. */
  removedSubagents: WorkspaceId[];
  skipped: CleanupSkip[];
  failed: CleanupSkip[];
  cancelled: boolean;
}

export async function executeCleanup(input: ExecuteCleanupInput): Promise<CleanupSummary> {
  const env = cleanupEnv(input);
  // A force preview was confirmed with its losses; executing that plan stays force even when a
  // caller only selected force for the preview (the panel's single-worktree close does this).
  const mode = input.mode === "force" || input.plan.mode === "force" ? "force" : "clean";
  const effective: ExecuteCleanupInput = { ...input, mode };
  const summary: CleanupSummary = {
    removedWorkspaces: [],
    removedSubagents: [],
    skipped: [],
    failed: [],
    cancelled: false,
  };
  for (const group of input.plan.groups) {
    await runChildren(env, effective, group.repositoryId, group.children, summary);
    await runWorkspaces(env, effective, group, summary);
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
        mode: input.mode ?? "clean",
        counted: null,
        liveSessionPaths: env.liveSessionPaths,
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
      const force = (input.mode ?? "clean") === "force";
      await removeChildWorkspace({
        registry: env.registry,
        config: env.config,
        lockDir: env.lockDir,
        workspaceId: child.workspaceId,
        reason: "cleanup removed this subagent worktree",
        ...(force ? { force: true, discardDirty: true, acknowledgeUniqueCommits: true } : {}),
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

/**
 * Remove the planned root worktrees of one repository, revalidating each with the lifecycle removal
 * guards after the preview. The branch always stays; `force` is what allows discarding uncommitted
 * changes, and the bound workspace is never a candidate.
 */
async function runWorkspaces(
  env: CleanupEnv,
  input: ExecuteCleanupInput,
  group: ExecuteCleanupInput["plan"]["groups"][number],
  summary: CleanupSummary,
): Promise<void> {
  const repositoryId = group.repositoryId;
  const repoPath = group.repoPath ?? env.config.layout.root;
  const mode = input.mode ?? "clean";
  for (const plan of group.workspaces) {
    if (!plan.removable) continue;
    // Revalidation: the workspace this session is bound to is never a candidate, even if the
    // preview was taken before the binding changed.
    if (plan.workspaceId === input.currentWorkspaceId) continue;
    if (input.cancel?.aborted === true) {
      summary.cancelled = true;
      return;
    }
    // Revalidate the exact row immediately before acting, so a stale preview never removes an
    // unremovable/external row and external rows stay consistent with the preview.
    const fresh = (
      await workspacePlans({
        registry: env.registry,
        git: env.git,
        repositoryId,
        primaryPath: repoPath,
        currentWorkspaceId: input.currentWorkspaceId ?? null,
        mode,
        only: [plan.workspaceId],
        liveSessionPaths: env.liveSessionPaths,
      })
    ).find((entry) => entry.workspaceId === plan.workspaceId);
    if (fresh === undefined) {
      summary.skipped.push({
        repositoryId,
        workspaceId: plan.workspaceId,
        reason: "the worktree is no longer registered or its directory is gone",
      });
      continue;
    }
    if (!fresh.removable) {
      summary.skipped.push({
        repositoryId,
        workspaceId: plan.workspaceId,
        reason: `state changed since the preview: ${fresh.reasons.join(", ")}`,
      });
      continue;
    }
    let lock: LockHandle | null = null;
    try {
      // A worktree with no registry record is removed through Git directly; the rest go through
      // the guarded lifecycle removal. Both keep the branch and preserve sessions/ODD records.
      if (plan.unmanaged === true) {
        const journalId = env.registry.journal.start(`repo:${repositoryId}`, "workspace_cleanup", {
          workspaceId: plan.workspaceId,
          path: plan.path,
          mode,
        });
        await env.git.removeWorktree(repoPath, plan.path, {
          force: mode === "force",
        });
        env.registry.journal.complete(journalId, { path: plan.path });
        summary.removedWorkspaces.push(plan.workspaceId);
        continue;
      }
      lock = env.workspaceLock(plan.workspaceId);
      const journalId = env.registry.journal.start(`repo:${repositoryId}`, "workspace_cleanup", {
        workspaceId: plan.workspaceId,
        path: plan.path,
        mode,
      });
      const result = await removeWorkspace({
        registry: env.registry,
        config: env.config,
        lockDir: env.lockDir,
        workspaceId: plan.workspaceId,
        discardDirty: mode === "force",
        acknowledgeUniqueCommits: true,
        ...(mode === "force" ? { force: true } : {}),
      });
      env.registry.journal.complete(journalId, { path: plan.path });
      summary.removedWorkspaces.push(plan.workspaceId);
      for (const childId of result.removedChildren) {
        if (!summary.removedSubagents.includes(childId)) {
          summary.removedSubagents.push(childId);
        }
      }
    } catch (error) {
      summary.failed.push({
        repositoryId,
        workspaceId: plan.workspaceId,
        reason: errorMessage(error),
      });
    } finally {
      lock?.release();
    }
  }
}
