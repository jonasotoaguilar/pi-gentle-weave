/**
 * Scoped cleanup (PRD 4.5.1): legacy provisional roots recorded by older builds, plus
 * settled delegation children and orphans.
 *
 * Preview is non-destructive and lock-free; execution revalidates each candidate, locks only
 * around its own operation, journals independently, and reports removed/archived/skipped/failed
 * with a session deletion count that is always zero.
 */

export type { ArchivedSessionInfo } from "./archived.ts";
export { archivedSessions } from "./archived.ts";
export type { CleanupContext, CleanupEnv } from "./env.ts";
export { cleanupEnv } from "./env.ts";
export type {
  CleanupRemoval,
  CleanupSkip,
  CleanupSummary,
  ExecuteCleanupInput,
} from "./execute.ts";
export { executeCleanup } from "./execute.ts";
export { measureWorkspaceBytes } from "./measure.ts";
export type {
  CleanupAction,
  CleanupPreview,
  CleanupPreviewInput,
  CleanupRepositoryGroup,
  CleanupScope,
  CleanupTotals,
  CleanupWorkspacePlan,
  SkippedRepository,
} from "./preview.ts";
export { previewCleanup } from "./preview.ts";
