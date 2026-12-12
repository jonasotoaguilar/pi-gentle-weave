/**
 * Scoped provisional-cleanup wiring (PRD 4.5.1).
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
export function describePreview(preview: CleanupPreview): string {
  const { totals } = preview;
  const bytes = totals.reclaimableBytes === null ? "unknown" : `${totals.reclaimableBytes} bytes`;
  const subagents = totals.subagents;
  return `scope=${preview.scope} repositories=${totals.repositories} eligible=${totals.eligible} protected=${totals.protected} retire=${totals.retirable} archive=${totals.archivable} sessions=${totals.sessions} subagent-worktrees=${subagents.removable}/${subagents.total} (protected ${subagents.protected}, orphans ${subagents.orphan}) reclaimable=${bytes}`;
}
