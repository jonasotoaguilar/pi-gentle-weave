/**
 * Reconciliation types, hooks and errors. Pi-independent.
 *
 * A changeset is always described by the three trees a three-way reconciliation needs: the
 * worker's base snapshot `B`, the worker result `W`, and the parent content the merge runs
 * against. The engine never re-applies the parent modifications that `B` already contains.
 */

import type { WorkspaceConfig } from "../config.ts";
import type { ChangeEntry } from "../git/index.ts";
import type { Registry } from "../registry/index.ts";
import type {
  AgentRole,
  DelegationId,
  IntegrationId,
  IntegrationStatus,
  SnapshotId,
  WorkspaceId,
} from "../types.ts";

/** Journal scope/operation under which a publication is recorded. */
export const RECONCILE_JOURNAL_SCOPE = "reconcile";
export const PUBLISH_JOURNAL_OPERATION = "publish";

/** Git modes the reconciliation engine treats as content kinds. */
export const SYMLINK_MODE = "120000";
export const EXECUTABLE_MODE = "100755";

/** Whether a verifier ran against the revision this result produces. */
export interface VerifierFreshness {
  fresh: boolean;
  revision: string | null;
}

/** Detection state of the parent: content generation plus the durable pre-apply snapshot. */
export interface ParentState {
  parentWorkspaceId: WorkspaceId;
  headRevision: string | null;
  indexTreeHash: string;
  worktreeTreeHash: string;
  /** Commit holding the parent worktree content as it was before publication. */
  preApplyCommit: string;
  generation: string;
}

/** What the caller hands the engine: the captured delta plus where it came from. */
export interface ChangesetDescriptor {
  /** Child workspace path holding the worker result (retained for diagnosis on conflict). */
  workspacePath: string;
  /** Role that produced the result; drives role protection. */
  role: AgentRole;
  /** Worker base tree `B`. */
  baseTreeHash: string;
  /** Worker result tree `W`. */
  resultTreeHash: string;
  /** Parent revision the worker was forked from. */
  baseRevision: string | null;
  /** Delta `B -> W` captured from the worker workspace. */
  changes: readonly ChangeEntry[];
  snapshotId: SnapshotId | null;
}

/** A file mutation the engine performs; replaceable so an interrupted publish can be tested. */
export interface FileWriteRequest {
  /** Repository-relative path. */
  path: string;
  /** Absolute path of the target file. */
  absolutePath: string;
  /** Target content, or null together with `mode === null` for a deletion. */
  content: Buffer | null;
  /** Git mode ("100644", "100755", "120000"), or null for a deletion. */
  mode: string | null;
  /** Symlink target when `mode` is "120000". */
  link: string | null;
}

export interface ReconcilePublishContext {
  repoPath: string;
  parentWorkspaceId: WorkspaceId;
  /** Content generation of the parent observed during detection. */
  parentGeneration: string;
  mergedTreeHash: string;
  candidateTreeHash: string;
  entries: readonly PublishEntry[];
}

export interface ReconcileHooks {
  /**
   * Called after the candidate has been staged and before any parent file is touched.
   * Any parent change made here is detected by the pre-publication revalidation.
   */
  beforePublish?(context: ReconcilePublishContext): Promise<void> | void;
  /** Per-file writer; the default performs an atomic temp-file rename (or unlink/symlink). */
  writeFile?(request: FileWriteRequest): Promise<void> | void;
}

/** Why an integration could not be merged. */
export type IntegrationFailure =
  | "conflict"
  | "parent_changed"
  | "publish_failed"
  | "unmerged_index"
  | "role_violation";

/** Concrete next step the caller may take for a changeset that was not merged. */
export type RecoveryAction =
  | "inspect"
  | "retry"
  | "discard"
  | "recover_interrupted"
  | "rerun_verification";

/** Content of one path before and after publication, as recorded in the journal. */
export interface BeforeState {
  worktreeExists: boolean;
  mode: string | null;
  symlink: boolean;
  /** Blob hash of the pre-apply worktree content, null when the path did not exist. */
  hash: string | null;
  index: { mode: string; hash: string } | null;
}

export interface AfterState {
  exists: boolean;
  hash: string | null;
  mode: string | null;
  symlink: boolean;
}

export interface PublishEntry {
  path: string;
  /** Whether the integrated content is written to the parent index as well as the worktree. */
  staged: boolean;
  before: BeforeState;
  after: AfterState;
}

export interface IntegrateChangesetOptions {
  repoPath: string;
  /** Registry integration this changeset belongs to; used for the journal correlation. */
  integrationId?: IntegrationId;
  parentWorkspaceId: WorkspaceId;
  changeset: ChangesetDescriptor;
  registry: Registry;
  config: WorkspaceConfig;
  /** Directory for the from-parent content and the cross-process lock. Defaults to the state dir. */
  stateDir?: string;
  lockTimeoutMs?: number;
  /** Fencing generation the caller observed for the parent; a stale value aborts the run. */
  fence?: number;
  hooks?: ReconcileHooks;
}

export interface IntegrateChangesetResult {
  /** True only after the merged content is durably applied to the parent worktree and index. */
  applied: boolean;
  /** Merged content tree, null when the merge conflicted or failed before merging. */
  mergedTreeHash: string | null;
  /** Tree of the staged candidate (parent index plus integrated content), null on conflict. */
  candidateTreeHash: string | null;
  changedPaths: string[];
  conflictPaths: string[];
  /** Journal entry of the publication, null when the parent was never touched. */
  journalId: number | null;
  parentRevision: string | null;
  /** Content generation observed during detection. */
  parentGeneration: string;
  /** Content generation observed immediately before publication. */
  publishedGeneration: string | null;
  failure: IntegrationFailure | null;
}

/** A change the role policy refuses to reconcile. */
export interface ProtectedChange {
  path: string;
  status: ChangeEntry["status"];
  reason: string;
}

/** Why a safe integration point is unavailable right now. */
export type SafePointBlockerKind =
  | "parent_missing"
  | "parent_mid_turn"
  | "in_flight_writer"
  | "live_writer_lease";

export interface SafePointBlocker {
  kind: SafePointBlockerKind;
  /** Delegation or workspace the blocker refers to. */
  id: string | null;
}

export interface IntegrationOutcome {
  integrationId: IntegrationId;
  parentWorkspaceId: WorkspaceId;
  delegationId: DelegationId | null;
  taskId: string | null;
  attemptId: string | null;
  status: IntegrationStatus;
  /** True only after durable application; `merged` is never reported without it. */
  applied: boolean;
  changedPaths: string[];
  conflictPaths: string[];
  unexpectedChanges: ProtectedChange[];
  recoveryActions: RecoveryAction[];
  /** True when the completed worker was left `integration_pending` until a safe point. */
  queued: boolean;
  /** Safe-point blockers observed when the integration stayed `pending`. */
  safePointBlockers?: SafePointBlocker[];
  failure: IntegrationFailure | null;
  journalId: number | null;
  parentRevision: string | null;
  parentGeneration: string | null;
  snapshotId: string | null;
  sourceRevision: string | null;
  targetRevision: string | null;
  verifier: VerifierFreshness;
  cleanup: {
    changeset: "retained" | "removed" | "not_created";
    /**
     * What actually happened to the child worktree. Reconciliation never removes it, so it stays
     * `retained` here; the decision layer rewrites the persisted outcome to `removed` once it
     * removed the child after a durable merge.
     */
    workspace: "retained" | "removed";
  };
  changesetPath: string | null;
}

/** Thrown when the parent changed between detection and publication. */
export class ParentChangedError extends Error {
  readonly parentWorkspaceId: WorkspaceId;
  readonly expectedGeneration: string;
  readonly actualGeneration: string;

  constructor(
    parentWorkspaceId: WorkspaceId,
    expectedGeneration: string,
    actualGeneration: string,
  ) {
    super(
      `parent workspace ${parentWorkspaceId} changed while the changeset was being reconciled ` +
        `(expected generation ${expectedGeneration}, found ${actualGeneration})`,
    );
    this.name = "ParentChangedError";
    this.parentWorkspaceId = parentWorkspaceId;
    this.expectedGeneration = expectedGeneration;
    this.actualGeneration = actualGeneration;
  }
}

/** Thrown when the parent index holds unresolved conflicts; the engine never overwrites them. */
export class ParentUnmergedError extends Error {
  readonly parentWorkspaceId: WorkspaceId;
  readonly paths: string[];

  constructor(parentWorkspaceId: WorkspaceId, paths: string[]) {
    super(`parent workspace ${parentWorkspaceId} has unresolved conflicts: ${paths.join(", ")}`);
    this.name = "ParentUnmergedError";
    this.parentWorkspaceId = parentWorkspaceId;
    this.paths = [...paths];
  }
}

/** Thrown when an integration is driven from a state it cannot leave. */
export class InvalidIntegrationStateError extends Error {
  readonly integrationId: IntegrationId;
  readonly status: IntegrationStatus;

  constructor(integrationId: IntegrationId, status: IntegrationStatus, reason: string) {
    super(`integration ${integrationId} cannot be processed in status ${status}: ${reason}`);
    this.name = "InvalidIntegrationStateError";
    this.integrationId = integrationId;
    this.status = status;
  }
}

/** Thrown when the retained changeset needed to retry an integration is gone. */
export class MissingChangesetError extends Error {
  readonly integrationId: IntegrationId;

  constructor(integrationId: IntegrationId) {
    super(`no retained changeset for integration ${integrationId}`);
    this.name = "MissingChangesetError";
    this.integrationId = integrationId;
  }
}
