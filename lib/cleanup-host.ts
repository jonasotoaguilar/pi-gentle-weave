/**
 * Scoped cleanup wiring for delegated worktrees (PRD 4.5.1).
 *
 * The engine lives in `lib/cleanup/`: preview is non-destructive and lock-free, execution
 * revalidates every candidate, locks only around its own operation and never deletes sessions,
 * branches or unpublished work. This module adapts it to the command surface, which shows the
 * preview first and asks for confirmation before executing the exact previewed plan.
 */

import {
  type CleanupPreview,
  type CleanupScope,
  type CleanupSummary,
  executeCleanup,
  previewCleanup,
} from "./cleanup/index.ts";
import type { WorkspaceConfig } from "./config.ts";
import type { Registry } from "./registry/index.ts";
import type { WorkspaceId } from "./types.ts";

export type { CleanupPreview, CleanupScope, CleanupSummary };

export interface CleanupRequest {
  scope: CleanupScope;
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
      repoPath: request.repoPath,
      registry: request.registry,
      config: request.config,
      currentWorkspaceId: request.currentWorkspaceId ?? null,
    });
  },
  async execute(request, preview) {
    return await executeCleanup({
      plan: preview,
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
export function describePreview(preview: CleanupPreview): string {
  const { totals } = preview;
  const subagents = totals.subagents;
  const scope =
    preview.scope === "project" ? "this project" : `all ${totals.repositories} registered projects`;
  const count = subagents.removable;
  if (count === 0) {
    const held = subagents.protected + subagents.orphan;
    const nothing =
      held === 0
        ? "no delegated worktree is waiting to be removed"
        : `none of the ${held} delegated worktrees can be removed yet`;
    return `Nothing to clean in ${scope}: ${nothing}. Workspaces you created, sessions, branches and uncommitted work are never touched.`;
  }
  const what = count === 1 ? "delegated worktree" : `${count} delegated worktrees`;
  return `Clean up ${what} in ${scope}? ${
    subagents.protected + subagents.orphan > 0
      ? `${subagents.protected + subagents.orphan} more stay protected. `
      : ""
  }Sessions, branches and uncommitted work are never touched.`;
}
