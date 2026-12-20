/**
 * Durable state layer: SQLite registry, operation journal, cross-process locks and writer leases
 * with fencing. Pi-independent; every registry method is synchronous and transactional.
 */

export type { LeaseOptions, LeaseOwner } from "./lease.ts";
export {
  acquireLease,
  assertFence,
  getLease,
  heartbeatLease,
  LeaseHeldError,
  listLeases,
  releaseLease,
  StaleFenceError,
  takeLease,
} from "./lease.ts";
export type { LockHandle, LockInfo, LockOptions } from "./lock.ts";
export {
  acquireParentLock,
  acquireRepoLock,
  LockOwnershipError,
  LockTimeoutError,
  parentLockPath,
  repoLockPath,
} from "./lock.ts";
export { defaultRegistryPath, defaultStateDir } from "./paths.ts";
export type {
  PrimaryClaimOptions,
  PrimaryClaimOwner,
  PrimaryClaimRecord,
} from "./primary-claim.ts";
export {
  acquirePrimaryClaim,
  getPrimaryClaim,
  releasePrimaryClaim,
} from "./primary-claim.ts";
export type { ProcessOwner } from "./process.ts";
export { isOwnerAlive, isProcessAlive, processStartMarker } from "./process.ts";
export type {
  AssociationInput,
  CreateWorkspaceIntent,
  DelegationFilter,
  DelegationInput,
  ExecutionStatus,
  IdentityIntent,
  IdentityTransition,
  IntegrationInput,
  IntegrationRecord,
  JournalFilter,
  JournalState,
  MarkCreatedPatch,
  NamingSource,
  OddPatch,
  Registry,
  RegistryDelegationRecord,
  RegistryOptions,
  RepositoryInput,
  SessionFilter,
  SessionInput,
  SessionOddAssociation,
  SessionOddInput,
  SnapshotInput,
  WorkspaceFilter,
} from "./registry.ts";
export { openRegistry } from "./registry.ts";
export { SCHEMA_VERSION } from "./schema.ts";
