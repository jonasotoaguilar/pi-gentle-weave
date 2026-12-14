/**
 * Scoped cleanup wiring for delegated worktrees (PRD 4.5.1).
 *
 * The engine lives in `lib/cleanup/`: preview is non-destructive and lock-free, execution
 * revalidates every candidate, locks only around its own operation and never deletes sessions,
 * branches or unpublished work. This module adapts it to the command surface, which shows the
 * preview first and asks for confirmation before executing the exact previewed plan.
 */

import {
  type CleanupMode,
  type CleanupPreview,
  type CleanupScope,
  type CleanupSummary,
  executeCleanup,
  previewCleanup,
} from "./cleanup/index.ts";
import type { WorkspaceConfig } from "./config.ts";
import type { Registry } from "./registry/index.ts";
import type { WorkspaceId } from "./types.ts";

export type { CleanupMode, CleanupPreview, CleanupScope, CleanupSummary };

export interface CleanupRequest {
  scope: CleanupScope;
  mode?: CleanupMode | undefined;
  repoPath: string;
  registry: Registry;
  config: WorkspaceConfig;
  currentWorkspaceId?: WorkspaceId | null;
}

export interface CleanupEngine {
  /** Non-destructive preview; nothing is locked or removed. */
  preview(request: CleanupRequest): Promise<CleanupPreview>;
  /** Executes exactly the previewed plan after confirmation, revalidating each candidate. */
  execute(request: CleanupRequest, preview: CleanupPreview): Promise<CleanupSummary>;
}

const cleanupEngine: CleanupEngine = {
  async preview(request) {
    return await previewCleanup({
      scope: request.scope,
      mode: request.mode ?? "clean",
      repoPath: request.repoPath,
      registry: request.registry,
      config: request.config,
      currentWorkspaceId: request.currentWorkspaceId ?? null,
    });
  },
  async execute(request, preview) {
    return await executeCleanup({
      plan: preview,
      mode: request.mode ?? "clean",
      registry: request.registry,
      config: request.config,
      currentWorkspaceId: request.currentWorkspaceId ?? null,
    });
  },
};

/** The wired cleanup engine. */
export function loadCleanupEngine(): CleanupEngine {
  return cleanupEngine;
}

/** One-line summary of a preview, shown before confirmation. */
/**
 * What a cleanup would do, in the words a person reads before confirming it. It says the scope,
 * how many delegated worktrees would be removed and what is never touched, because the count is the
 * only thing the confirmation is about.
 */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export function describePreview(preview: CleanupPreview): string {
  const { totals } = preview;
  const scope =
    preview.scope === "project" ? "this project" : `all ${totals.repositories} registered projects`;
  const workspaces = totals.workspaces;
  const subagents = totals.subagents;
  const parts: string[] = [];
  if (workspaces.removable > 0) {
    const what = workspaces.removable === 1 ? "worktree" : `${workspaces.removable} worktrees`;
    parts.push(
      `${what} (${workspaces.removable - workspaces.lossy} clean${workspaces.lossy > 0 ? `, ${workspaces.lossy} with uncommitted changes` : ""})`,
    );
    if (workspaces.lossy > 0) {
      parts.push(
        `that discards ${workspaces.modified} modified and ${workspaces.untracked} untracked path(s)`,
      );
    }
  }
  if (subagents.removable > 0) {
    parts.push(`${subagents.removable} delegated subagent worktree(s)`);
  }
  if (parts.length === 0) {
    return `Nothing to clean in ${scope}: no managed worktree is removable under this mode. Sessions, branches and uncommitted work are never touched.`;
  }
  const head = `Clean up ${parts.join(" and ")} in ${scope}?`;
  const tail =
    workspaces.lossy > 0
      ? "The branch is kept, sessions are kept, and the listed uncommitted changes are discarded."
      : "Branches and sessions are kept and nothing uncommitted is discarded.";
  const space =
    workspaces.reclaimableBytes > 0
      ? ` It would reclaim ${formatBytes(workspaces.reclaimableBytes)} on disk.`
      : "";
  return `${head} ${tail}${space}`;
}
