import type { WorkspaceConfig } from "../config.ts";
import type { Registry } from "../registry/index.ts";
import type {
  AgentRole,
  Clock,
  DelegationId,
  Lifecycle,
  Provenance,
  RepositoryId,
  SessionAssociation,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import type { GitOps } from "./gitops.ts";

/** Common inputs of every lifecycle operation. */
export interface LifecycleContext {
  registry: Registry;
  config: WorkspaceConfig;
  /** Directory holding the cross-process lock files. Defaults to the state directory. */
  lockDir?: string;
  clock?: Clock;
  /** Per-operation Git overrides (adapters, tests). */
  git?: Partial<GitOps>;
}

export interface RootWorkspaceOptions extends LifecycleContext {
  repoPath: string;
  /**
   * Manual display name, required for a root created here: nothing is named provisionally.
   * ODD workspaces are created by `createOrReuseOddWorkspace`, named from the ODD at creation.
   */
  name?: string | null;
  /** Explicit base branch/commit; defaults to the configured base, then `HEAD`. */
  base?: string | null;
  /** Defaults to `manual`; automatic provisioning asks for `automatic`. */
  provenance?: "automatic" | "manual";
  /** Explicit id so a retried creation is idempotent. */
  id?: WorkspaceId;
}

export interface ChildWorkspaceOptions extends LifecycleContext {
  parentWorkspaceId: WorkspaceId;
  role: AgentRole;
  delegationId: DelegationId;
  id?: WorkspaceId;
}

export interface WorkspaceOptions extends LifecycleContext {
  workspaceId: WorkspaceId;
}

export interface ReconcileOptions extends LifecycleContext {
  repoPath: string;
}

export interface AdoptOptions extends LifecycleContext {
  repoPath: string;
  path: string;
  /** Why the worktree is being adopted; `external` for a delegation registration. */
  provenance?: Extract<Provenance, "external" | "adopted">;
}

export interface ExternalWorktreeOptions {
  repoPath: string;
  registry: Registry;
  git?: Partial<GitOps>;
}

export interface RenameOptions extends WorkspaceOptions {
  displayName: string;
}

export interface RelocateOptions extends WorkspaceOptions {
  toPath: string;
  toBranch?: string | null;
}

export interface ArchiveOptions extends WorkspaceOptions {
  reason?: string | null;
}

export interface RemoveOptions extends WorkspaceOptions {
  /**
   * Explicitly discard dirty working state and unbacked-up ignored files. Everything that is
   * discarded is reported in the removal result.
   */
  discardDirty?: boolean;
  /** Acknowledge commits that exist only on this workspace branch (the branch is preserved). */
  acknowledgeUniqueCommits?: boolean;
}

export interface ExternalWorktree {
  repositoryId: RepositoryId;
  provenance: "external";
  path: string;
  adminDir: string | null;
  branch: string | null;
  head: string | null;
  detached: boolean;
}

export interface PendingMoveConfirmation {
  workspaceId: WorkspaceId;
  fromPath: string;
  toPath: string;
  adminDir: string | null;
}

export interface ReconcileResult {
  repositoryId: RepositoryId;
  /** Interrupted creations that were finished. */
  finished: WorkspaceRecord[];
  /** Interrupted creations that could not be finished and stay as recoverable records. */
  failed: WorkspaceRecord[];
  /** Managed workspaces whose directory is gone. */
  missing: WorkspaceRecord[];
  /** Workspaces that moved on disk and wait for explicit user confirmation. */
  moved: PendingMoveConfirmation[];
  /** Git worktrees that no managed workspace owns; adoption is always explicit. */
  external: ExternalWorktree[];
  /** Recorded moves applied at this safe boundary; refused ones keep their `pendingMove`. */
  relocations: PendingMoveOutcome[];
}

export interface RelocationResult {
  workspace: WorkspaceRecord;
  relocated: boolean;
  previousPath: string;
  /** Recorded intent when the physical move was deferred or refused. */
  pendingMove: { toPath: string; toBranch: string | null } | null;
  /** Why the physical move did not happen; null when it did. */
  reason: string | null;
}

/** Outcome of one recorded move handled by `applyPendingMoves`. */
export interface PendingMoveOutcome {
  workspaceId: WorkspaceId;
  /** Path after the attempt: the destination when it was applied, the current path otherwise. */
  path: string;
  previousPath: string;
  /** Still recorded when the move was refused, null once it was applied. */
  pendingMove: { toPath: string; toBranch: string | null } | null;
  reason: string | null;
  /** Blocker codes that kept the move in place; empty when it was applied. */
  blockers: string[];
}

export interface ApplyPendingMovesResult {
  repositoryId: RepositoryId;
  applied: PendingMoveOutcome[];
  /** Moves that still wait because their prerequisites do not hold. */
  refused: PendingMoveOutcome[];
}

export interface DiscardedState {
  dirty: boolean;
  untracked: boolean;
  conflicted: boolean;
  /** Repository-relative paths whose content is discarded. */
  paths: string[];
  /** Ignored local files that are not backed up and stay on disk. */
  notBackedUp: string[];
  uniqueCommits: number;
}

export interface RemovalResult {
  workspace: WorkspaceRecord;
  /** Removed directory, or null when it was already absent. */
  removedPath: string | null;
  discarded: DiscardedState | null;
  tombstoneJournalId: number;
  /** Conversation associations preserved by the archive. */
  associationsPreserved: number;
  /** Branch preserved on disk; never deleted by removal. */
  branch: string | null;
}

export interface TombstoneRecord {
  workspaceId: WorkspaceId;
  repositoryId: RepositoryId;
  kind: WorkspaceRecord["kind"];
  provenance: WorkspaceRecord["provenance"];
  lifecycle: Lifecycle;
  displayName: string;
  namingSource: WorkspaceRecord["namingSource"];
  path: string;
  previousPaths: string[];
  branch: string | null;
  baseRevision: string | null;
  recoveryRevision: string | null;
  primaryOdd: WorkspaceRecord["primaryOdd"];
  associatedOdds: WorkspaceRecord["associatedOdds"];
  activeOdd: string | null;
  associations: SessionAssociation[];
  reason: string | null;
  discarded: DiscardedState | null;
}

export interface CleanupEligibility {
  eligible: boolean;
  reasons: string[];
}

export interface CleanupCandidate extends CleanupEligibility {
  workspace: WorkspaceRecord;
}

export interface EligibilityContext extends LifecycleContext {
  /** Session-bound workspace that must never be cleaned while bound. */
  currentWorkspaceId?: WorkspaceId | null;
}

export interface CleanupCandidatesContext extends EligibilityContext {
  repositoryId?: RepositoryId;
}
