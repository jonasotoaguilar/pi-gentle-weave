/**
 * Domain types shared by every core module. Pi-independent.
 * All persisted identifiers are opaque strings produced by `newId` (see ids.ts).
 */

export type RepositoryId = string;
export type WorkspaceId = string;
export type SessionId = string;
export type DelegationId = string;
export type AttemptId = string;
export type SnapshotId = string;
export type IntegrationId = string;

/** root: persistent workspace; worker/verify: temporary child workspace of one delegation attempt. */
export type WorkspaceKind = "root" | "worker" | "verify";

/** How a workspace came to exist, independent of its name and path. */
export type Provenance = "automatic" | "manual" | "external" | "delegated" | "adopted";

/**
 * Runtime lifecycle. Dirty, conflicted, unpublished and merged are independent facts, not states.
 * `"provisional"` is kept for legacy rows and temporary delegation children only; no root
 * workspace is created provisional any more.
 */
export type Lifecycle = "provisional" | "active" | "suspended" | "archived" | "missing";

/** Creation progress, persisted before any Git operation (creation intent). */
export type CreationState = "intent" | "created" | "failed";

export type AgentRole = "worker" | "verify" | "explore" | "unknown";

/**
 * Isolation policy resolved for a role. `untouched` means the launch is left exactly as the model
 * wrote it; the plugin manages only `worker` and `verify`. `blocked` is a refusal.
 */
export type RolePolicy = "isolated_write" | "isolated_verify" | "untouched" | "blocked";

export type IntegrationStatus =
  | "not_applicable"
  | "pending"
  | "integrating"
  | "merged"
  | "conflict"
  | "failed"
  | "discarded";

export type SessionIdentityOutcome = "pending" | "preserved" | "assigned" | "unavailable";

export interface RepositoryRecord {
  id: RepositoryId;
  /** Canonical absolute path of the Git common directory. */
  commonDir: string;
  /** Canonical absolute path of the primary (protected) checkout. */
  primaryPath: string;
  createdAt: number;
}

export interface OddRef {
  /** Canonical repository-relative path, e.g. "odd/tasks/feature.md". */
  path: string;
  aliases: string[];
}

export interface WorkspaceRecord {
  id: WorkspaceId;
  repositoryId: RepositoryId;
  kind: WorkspaceKind;
  provenance: Provenance;
  lifecycle: Lifecycle;
  creationState: CreationState;
  /** Display name; "namingSource" tells where it came from. */
  displayName: string;
  /** `"provisional"` appears only on legacy rows written by older builds; nothing produces it now. */
  namingSource: "provisional" | "manual" | "odd";
  path: string;
  previousPaths: string[];
  branch: string | null;
  /** Revision (commit) this workspace was created from. */
  baseRevision: string | null;
  /** Revision recorded for restoration of an archived workspace. */
  recoveryRevision: string | null;
  /** Git administrative worktree directory (<common>/worktrees/<name>), null for the primary checkout. */
  gitAdminDir: string | null;
  primaryOdd: OddRef | null;
  associatedOdds: OddRef[];
  activeOdd: string | null;
  /** Parent workspace for child workspaces. */
  parentWorkspaceId: WorkspaceId | null;
  pendingMove: { toPath: string; toBranch: string | null } | null;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
}

export interface LeaseRecord {
  workspaceId: WorkspaceId;
  ownerSessionId: SessionId;
  ownerPid: number;
  /** Process start marker (e.g. /proc start time) used to detect PID reuse. */
  ownerStartMarker: string | null;
  /** Monotonic fencing generation, incremented on every acquisition. */
  generation: number;
  acquiredAt: number;
  heartbeatAt: number;
}

export interface SessionAssociation {
  sessionId: SessionId;
  workspaceId: WorkspaceId;
  /** Historical cwd aliases for messages recorded under this association. */
  cwd: string;
  associatedAt: number;
}

export interface SessionRecord {
  id: SessionId;
  repositoryId: RepositoryId;
  /** Session file path, when known. */
  file: string | null;
  name: string | null;
  identity: SessionIdentityOutcome;
  /** Intended identity title journaled before mutation (interrupted-naming recovery). */
  intendedTitle: string | null;
  meaningful: boolean;
  createdAt: number;
  lastActivityAt: number;
}

export interface DelegationRecord {
  id: DelegationId;
  attemptId: AttemptId;
  /** Native task id from the delegation tool. */
  taskId: string | null;
  role: AgentRole;
  parentWorkspaceId: WorkspaceId;
  childWorkspaceId: WorkspaceId | null;
  baseSnapshotId: SnapshotId | null;
  executionStatus: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  integrationStatus: IntegrationStatus;
  createdAt: number;
  updatedAt: number;
}

export interface SnapshotRecord {
  id: SnapshotId;
  workspaceId: WorkspaceId;
  /** Git tree object id of the captured state. */
  treeHash: string;
  /** Commit holding the tree, referenced by a private ref so it is never garbage collected. */
  commitHash: string;
  /** Parent HEAD at capture time. */
  headRevision: string | null;
  createdAt: number;
}

export interface JournalEntry {
  id: number;
  scope: string;
  operation: string;
  /** JSON payload; never contains credentials. */
  payload: unknown;
  state: "started" | "completed" | "failed" | "rolled_back";
  createdAt: number;
  updatedAt: number;
}

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };
