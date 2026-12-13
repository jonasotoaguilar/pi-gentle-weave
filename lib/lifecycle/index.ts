/**
 * Workspace lifecycle engine (PRD 4.1, 4.3, 4.4, 4.5, 4.5.1).
 *
 * Creation persists its intent before any mutating Git operation, reconciliation never adopts or
 * removes an unmanaged checkout automatically, relocation is journalled and reversible, removal is
 * guarded and archival-first, and provisional cleanup fails closed on every unknown condition.
 */

export { leaseBlocker } from "./blockers.ts";
export type { ChildRemovalResult, RemoveChildWorkspaceOptions } from "./child-removal.ts";
export { childSnapshotRef, removeChildWorkspace } from "./child-removal.ts";
export type { ChildCapacity } from "./create.ts";
export {
  childCapacity,
  createChildWorkspace,
  createRootWorkspace,
} from "./create.ts";
export {
  eligibilityForProvisionalCleanup,
  emptyWorkspaceCleanupCandidates,
} from "./eligibility.ts";
export type { LifecycleEnv } from "./env.ts";
export { directoryExists, directoryExistsSync, lifecycleEnv, livenessReasons } from "./env.ts";
export type { WorkspaceBlocker } from "./errors.ts";
export {
  AdoptionRefusedError,
  ChildWorkspaceLimitError,
  DestinationExistsError,
  LifecycleError,
  WorkspaceBlockedError,
  WorkspaceNotFoundError,
} from "./errors.ts";
export type { DelegationParent, DelegationParentOptions, ParentRef } from "./external.ts";
export { resolveDelegationParent } from "./external.ts";
export type { GitOps } from "./gitops.ts";
export { defaultGitOps, gitOps } from "./gitops.ts";
export type {
  CreateOrReuseOddWorkspaceOptions,
  CreateOrReuseOddWorkspaceResult,
} from "./odd-workspace.ts";
export { createOrReuseOddWorkspace } from "./odd-workspace.ts";
export {
  adoptExternalWorktree,
  externalWorktrees,
  reconcileOnStartup,
} from "./reconcile.ts";
export { archiveWorkspace, removeWorkspace } from "./removal.ts";
export type { SubWorkspaceOptions } from "./sub-workspace.ts";
export { carriesOdd, createSubWorkspace, subWorkspaceName } from "./sub-workspace.ts";
// Short transition names used by the specification.
export {
  applyPendingMoves,
  relocateWorkspace,
  relocateWorkspace as relocate,
  renameWorkspace,
  renameWorkspace as rename,
  resumeWorkspace,
  resumeWorkspace as resume,
  suspendWorkspace,
  suspendWorkspace as suspend,
} from "./transitions.ts";
export type {
  AdoptOptions,
  ApplyPendingMovesResult,
  ArchiveOptions,
  ChildWorkspaceOptions,
  CleanupCandidate,
  CleanupCandidatesContext,
  CleanupEligibility,
  DiscardedState,
  EligibilityContext,
  ExternalWorktree,
  ExternalWorktreeOptions,
  LifecycleContext,
  PendingMoveConfirmation,
  PendingMoveOutcome,
  ReconcileOptions,
  ReconcileResult,
  RelocateOptions,
  RelocationResult,
  RemovalResult,
  RemoveOptions,
  RenameOptions,
  RootWorkspaceOptions,
  TombstoneRecord,
  WorkspaceOptions,
} from "./types.ts";
