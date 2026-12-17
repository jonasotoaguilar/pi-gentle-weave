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
  const plans = preview.groups
    .flatMap((group) => group.workspaces)
    .filter((plan) => plan.removable);
  const loss = plans.reduce(
    (sum, plan) => ({
      dirtyFiles: sum.dirtyFiles + (plan.loss?.dirtyFiles ?? plan.dirtyFiles),
      untrackedFiles: sum.untrackedFiles + (plan.loss?.untrackedFiles ?? plan.untrackedFiles),
      uniqueCommits: sum.uniqueCommits + plan.uniqueCommits,
      isolatedChildren: sum.isolatedChildren + plan.isolatedChildren,
      pendingIntegrations: sum.pendingIntegrations + plan.pendingIntegrations,
    }),
    {
      dirtyFiles: 0,
      untrackedFiles: 0,
      uniqueCommits: 0,
      isolatedChildren: 0,
      pendingIntegrations: 0,
    },
  );
  const lineCount = workspaces.added + workspaces.removed;
  const files = loss.dirtyFiles > 0 ? loss.dirtyFiles : workspaces.modified;
  const losses: string[] = [];
  if (files > 0 || lineCount > 0) {
    const linePart =
      lineCount > 0 ? ` (${lineCount} lines: +${workspaces.added} −${workspaces.removed})` : "";
    const untrackedPart = loss.untrackedFiles > 0 ? `, ${loss.untrackedFiles} untracked` : "";
    losses.push(
      `uncommitted changes in ${files} ${files === 1 ? "file" : "files"}${untrackedPart}${linePart}`,
    );
  }
  if (loss.uniqueCommits > 0) {
    losses.push(
      `${loss.uniqueCommits} unique ${loss.uniqueCommits === 1 ? "commit" : "commits"} (branch kept)`,
    );
  }
  if (loss.isolatedChildren > 0) {
    losses.push(
      `${loss.isolatedChildren} isolated child ${loss.isolatedChildren === 1 ? "worktree" : "worktrees"}`,
    );
  }
  if (loss.pendingIntegrations > 0) {
    losses.push(
      `${loss.pendingIntegrations} pending ${loss.pendingIntegrations === 1 ? "integration" : "integrations"}`,
    );
  }
  const lossText = losses.length === 0 ? "" : `, losing ${losses.join(", ")}`;
  const warning =
    count === 1
      ? " Closing deletes the worktree and its isolated children; branches are kept."
      : " Closing deletes these worktrees and their isolated children; branches are kept.";
  const bytes = workspaces.reclaimableBytes;
  const space = bytes === undefined || bytes <= 0 ? "" : ` Frees ${formatBytes(bytes)}.`;
  return `Cleanup: remove ${worktrees}${projects}${lossText}.${warning}${space}`;
}
