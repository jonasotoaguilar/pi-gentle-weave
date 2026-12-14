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
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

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
  // Lines when Git can count them; an untracked file has no diff line, so it is named as a file.
  const lineCount = workspaces.added + workspaces.removed;
  const files = workspaces.modified;
  const lines =
    workspaces.lossy === 0
      ? ""
      : lineCount > 0
        ? `, losing ${lineCount} lines of uncommitted changes (+${workspaces.added} −${workspaces.removed})`
        : `, losing uncommitted changes in ${files} ${files === 1 ? "file" : "files"}`;
  const bytes = workspaces.reclaimableBytes;
  const space = bytes === undefined || bytes <= 0 ? "" : ` Frees ${formatBytes(bytes)}.`;
  return `Cleanup: remove ${worktrees}${projects}${lines}.${space}`;
}
