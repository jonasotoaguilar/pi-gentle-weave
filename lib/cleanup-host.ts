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
  /** Restrict to one workspace: managed id or `unmanaged:<path>`. */
  only?: readonly string[] | undefined;
  repoPath: string;
  registry: Registry;
  config: WorkspaceConfig;
  currentWorkspaceId?: WorkspaceId | null;
  liveSessionPaths?: readonly string[] | undefined;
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
      only: request.only,
      repoPath: request.repoPath,
      registry: request.registry,
      config: request.config,
      currentWorkspaceId: request.currentWorkspaceId ?? null,
      liveSessionPaths: request.liveSessionPaths,
    });
  },
  async execute(request, preview) {
    return await executeCleanup({
      plan: preview,
      mode: request.mode ?? "clean",
      registry: request.registry,
      config: request.config,
      currentWorkspaceId: request.currentWorkspaceId ?? null,
      liveSessionPaths: request.liveSessionPaths,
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
/**
 * The confirmation, short and only with the facts that apply: how many worktrees go, the lines a
 * force removal would discard, how many projects are touched when the scope is every project, and
 * the disk space that comes back. Nothing else.
 */
export function describePreview(preview: CleanupPreview): string {
  const { totals } = preview;
  const workspaces = totals.workspaces;
  const subagents = totals.subagents;
  const count = workspaces.removable + subagents.removable;
  if (count === 0) {
    return preview.scope === "project"
      ? "Cleanup: nothing to remove in this project."
      : "Cleanup: nothing to remove in any registered project.";
  }
  const worktrees = count === 1 ? "1 worktree" : `${count} worktrees`;
  const projects =
    preview.scope === "global"
      ? ` across ${totals.repositories} ${totals.repositories === 1 ? "project" : "projects"}`
      : "";
  const plans = preview.groups
    .flatMap((group) => group.workspaces)
    .filter((plan) => plan.removable);
  const loss = plans.reduce(
    (sum, plan) => ({
      dirtyFiles: sum.dirtyFiles + (plan.loss?.dirtyFiles ?? plan.dirtyFiles),
    }),
    { dirtyFiles: 0 },
  );
  const losses: string[] = [];
  const files = loss.dirtyFiles > 0 ? loss.dirtyFiles : workspaces.modified;
  if (files > 0) losses.push(`${files} modified ${files === 1 ? "file" : "files"}`);
  const lossText = losses.length === 0 ? "" : ` Losing ${losses.join(", ")}.`;
  return `Remove ${worktrees}${projects}?${lossText}`;
}

/**
 * One specific worktree close: always one worktree, so no count. Only uncommitted work would be
 * lost (the branch keeps every commit); when there is none, say so.
 */
export function describeWorktreeRemoval(plan: {
  dirtyFiles?: number | undefined;
  lines?: { added: number; removed: number } | undefined;
  loss?: { dirtyFiles?: number | undefined } | undefined;
}): string {
  const files = plan.loss?.dirtyFiles ?? plan.dirtyFiles ?? 0;
  if (files === 0) return "Remove worktree? No uncommitted changes; nothing is lost.";
  const added = plan.lines?.added ?? 0;
  const removed = plan.lines?.removed ?? 0;
  if (added > 0 || removed > 0) {
    return `Remove worktree? Losing +${added} -${removed} uncommitted changes.`;
  }
  return `Remove worktree? Losing ${files} uncommitted ${files === 1 ? "file" : "files"}.`;
}
