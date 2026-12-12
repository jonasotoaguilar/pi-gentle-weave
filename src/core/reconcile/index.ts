/**
 * Reconciliation: three-way integration of worker changesets into their parent workspace,
 * safe-point scheduling, journaled recovery, role protection and integration notifications.
 * Pi-independent.
 */

export type {
  InspectRetainedOptions,
  RetainedDecisionOptions,
  RetainedDecisionResult,
  RetainedInspection,
} from "./decide.ts";
export { discardRetained, inspectRetained, integrateRetained } from "./decide.ts";
export { deltaPathsOf, integrateChangeset } from "./integrate.ts";
export type { IntegrationNotification } from "./notify.ts";
export { notificationFor } from "./notify.ts";
export type {
  DiscardChangesetOptions,
  DiscardChangesetResult,
  InspectChangesetOptions,
  InspectChangesetResult,
  IntegrateResultOptions,
  RetryIntegrationOptions,
} from "./orchestrate.ts";
export {
  discardChangeset,
  inspectChangeset,
  integrateResult,
  retryIntegration,
} from "./orchestrate.ts";
export type {
  RecoveredIntegration,
  RecoverInterruptedOptions,
  RecoveryOutcome,
  RecoveryReport,
} from "./recovery.ts";
export { recoverInterruptedIntegrations } from "./recovery.ts";
export type { RetainedWorkerResult, RetainWorkerResultOptions } from "./retain.ts";
export { retainWorkerResult } from "./retain.ts";
export type { RoleProtectionResult } from "./roles.ts";
export { verifyRoleProtection } from "./roles.ts";
export type {
  QueueForSafePointOptions,
  SafePointBlocker,
  SafePointBlockerKind,
  SafePointQuery,
  SafePointQueueResult,
} from "./safepoint.ts";
export {
  isSafeIntegrationPoint,
  queueForSafePoint,
  safePointBlockers,
} from "./safepoint.ts";
export type { ChangesetRecord } from "./store.ts";
export * from "./types.ts";
