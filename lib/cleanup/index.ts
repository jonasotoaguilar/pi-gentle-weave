/**
 * Scoped cleanup (PRD 4.5.1): settled delegation children and orphans. A workspace a person
 * created is never a candidate.
 *
 * Preview is non-destructive and lock-free; execution revalidates each worktree, locks only
 * around its own operation, journals independently, and reports removed/skipped/failed.
 */

export type { WorkspaceLossReport } from "../lifecycle/index.ts";
export type { ArchivedSessionInfo } from "./archived.ts";
export { archivedSessions } from "./archived.ts";
export type { CleanupContext, CleanupEnv } from "./env.ts";
export { cleanupEnv } from "./env.ts";
export type { CleanupSkip, CleanupSummary, ExecuteCleanupInput } from "./execute.ts";
export { executeCleanup } from "./execute.ts";
export type {
  CleanupPreview,
  CleanupPreviewInput,
  CleanupRepositoryGroup,
  CleanupScope,
  CleanupTotals,
  SkippedRepository,
} from "./preview.ts";
export { previewCleanup } from "./preview.ts";
export type { CleanupMode, WorkspacePlan, WorkspaceTotals } from "./workspaces.ts";
