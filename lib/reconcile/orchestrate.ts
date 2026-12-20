/**
 * Integration orchestration.
 *
 * `integrateResult` drives one registry integration through
 * `pending -> integrating -> merged | conflict | failed | discarded`, persists the changeset
 * before touching the parent, and never reports `merged` before the engine confirmed durable
 * application. `inspect`, `retry` and `discard` are the minimal reconciliation surface; none of
 * them delegates work.
 */

import type { WorkspaceConfig } from "../config.ts";
import { defaultStateDir, type IntegrationRecord, type Registry } from "../registry/index.ts";
import type { DelegationId, WorkspaceId } from "../types.ts";
import { deltaPathsOf, integrateChangeset } from "./integrate.ts";
import { verifyRoleProtection } from "./roles.ts";
import { safePointBlockers } from "./safepoint.ts";
import {
  type ChangesetRecord,
  changesetDirectory,
  deleteChangesetRef,
  loadChangesetRecord,
  loadIntegrationOutcome,
  removeChangesetRecord,
  saveChangesetRecord,
  saveIntegrationOutcome,
} from "./store.ts";
import {
  type ChangesetDescriptor,
  type IntegrateChangesetResult,
  type IntegrationFailure,
  type IntegrationOutcome,
  InvalidIntegrationStateError,
  MissingChangesetError,
  ParentChangedError,
  ParentUnmergedError,
  type ProtectedChange,
  type ReconcileHooks,
  type RecoveryAction,
  type VerifierFreshness,
} from "./types.ts";

const NOT_FRESH: VerifierFreshness = { fresh: false, revision: null };

export interface IntegrateResultOptions {
  registry: Registry;
  config: WorkspaceConfig;
  integrationId: string;
  /** Parent workspace path the changes are applied to. */
  repoPath: string;
  parentWorkspaceId: WorkspaceId;
  changeset: ChangesetDescriptor;
  stateDir?: string;
  lockTimeoutMs?: number;
  /** Fencing generation observed for the parent. */
  fence?: number;
  parentMidTurn?: boolean;
  verifier?: VerifierFreshness | null;
  hooks?: ReconcileHooks;
}

interface OutcomeContext {
  integration: IntegrationRecord;
  delegationId: DelegationId | null;
  taskId: string | null;
  attemptId: string | null;
  parentWorkspaceId: WorkspaceId;
  changeset: ChangesetDescriptor;
  verifier: VerifierFreshness;
  changesetPath: string;
}

function makeOutcome(
  context: OutcomeContext,
  patch: Partial<IntegrationOutcome> & Pick<IntegrationOutcome, "status">,
): IntegrationOutcome {
  return {
    integrationId: context.integration.id,
    parentWorkspaceId: context.parentWorkspaceId,
    delegationId: context.delegationId,
    taskId: context.taskId,
    attemptId: context.attemptId,
    status: patch.status,
    applied: patch.applied ?? false,
    changedPaths: patch.changedPaths ?? [],
    conflictPaths: patch.conflictPaths ?? [],
    unexpectedChanges: patch.unexpectedChanges ?? [],
    recoveryActions: patch.recoveryActions ?? [],
    queued: patch.queued ?? false,
    ...(patch.safePointBlockers === undefined
      ? {}
      : { safePointBlockers: patch.safePointBlockers }),
    failure: patch.failure ?? null,
    journalId: patch.journalId ?? null,
    parentRevision: patch.parentRevision ?? null,
    parentGeneration: patch.parentGeneration ?? null,
    snapshotId: patch.snapshotId ?? context.changeset.snapshotId,
    sourceRevision: patch.sourceRevision ?? context.integration.sourceRevision,
    targetRevision: patch.targetRevision ?? context.integration.targetRevision,
    verifier: patch.verifier ?? context.verifier,
    cleanup: patch.cleanup ?? { changeset: "retained", workspace: "retained" },
    changesetPath: context.changesetPath,
  };
}

function setStatus(
  registry: Registry,
  integration: IntegrationRecord,
  status: IntegrationOutcome["status"],
): void {
  registry.integrations.setStatus(integration.id, status);
  if (integration.delegationId !== null && status !== "integrating") {
    registry.delegations.setIntegrationStatus(integration.delegationId, status);
  }
}

const RETRYABLE: RecoveryAction[] = ["inspect", "retry", "discard"];
const DISCARD_ONLY: RecoveryAction[] = ["inspect", "discard"];

/** Reconcile one integration record into its parent workspace. */
export async function integrateResult(
  options: IntegrateResultOptions,
): Promise<IntegrationOutcome> {
  const { registry, integrationId } = options;
  const stateDir = options.stateDir ?? defaultStateDir();
  const integration = registry.integrations.get(integrationId);
  if (integration === null) {
    throw new Error(`integration not found: ${integrationId}`);
  }
  if (integration.status === "merged" || integration.status === "discarded") {
    throw new InvalidIntegrationStateError(
      integrationId,
      integration.status,
      "the integration already reached a terminal state",
    );
  }

  const delegation =
    integration.delegationId === null ? null : registry.delegations.get(integration.delegationId);
  const context: OutcomeContext = {
    integration,
    delegationId: integration.delegationId,
    taskId: delegation?.taskId ?? null,
    attemptId: delegation?.attemptId ?? null,
    parentWorkspaceId: options.parentWorkspaceId,
    changeset: options.changeset,
    verifier: options.verifier ?? NOT_FRESH,
    changesetPath: changesetDirectory(stateDir, integrationId),
  };

  // Retain the changeset before touching the parent, so inspect/retry/discard always work.
  const record: ChangesetRecord = {
    id: integrationId,
    integrationId,
    parentWorkspaceId: options.parentWorkspaceId,
    repoPath: options.repoPath,
    delegationId: integration.delegationId,
    descriptor: options.changeset,
    verifier: context.verifier,
    createdAt: Date.now(),
  };
  await saveChangesetRecord(stateDir, record);

  const protection = verifyRoleProtection(options.changeset.role, options.changeset.changes);
  if (protection.unexpected.length > 0) {
    setStatus(registry, integration, "failed");
    const outcome = makeOutcome(context, {
      status: "failed",
      failure: "role_violation",
      unexpectedChanges: protection.unexpected as ProtectedChange[],
      recoveryActions: DISCARD_ONLY,
    });
    await saveIntegrationOutcome(stateDir, outcome);
    return outcome;
  }

  const blockers = await safePointBlockers({
    registry,
    parentWorkspaceId: options.parentWorkspaceId,
    ...(options.parentMidTurn === undefined ? {} : { parentMidTurn: options.parentMidTurn }),
  });
  if (blockers.length > 0) {
    setStatus(registry, integration, "pending");
    const outcome = makeOutcome(context, {
      status: "pending",
      queued: true,
      safePointBlockers: blockers,
      recoveryActions: ["inspect"],
    });
    await saveIntegrationOutcome(stateDir, outcome);
    return outcome;
  }

  setStatus(registry, integration, "integrating");
  let result: IntegrateChangesetResult;
  try {
    result = await integrateChangeset({
      repoPath: options.repoPath,
      parentWorkspaceId: options.parentWorkspaceId,
      changeset: options.changeset,
      integrationId,
      registry,
      config: options.config,
      stateDir,
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
      ...(options.fence === undefined ? {} : { fence: options.fence }),
      ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    });
  } catch (error) {
    const failure: IntegrationFailure =
      error instanceof ParentChangedError
        ? "parent_changed"
        : error instanceof ParentUnmergedError
          ? "unmerged_index"
          : "publish_failed";
    setStatus(registry, integration, "failed");
    const outcome = makeOutcome(context, {
      status: "failed",
      failure,
      recoveryActions: RETRYABLE,
    });
    await saveIntegrationOutcome(stateDir, outcome);
    if (failure === "publish_failed") throw error;
    return outcome;
  }

  if (result.applied) {
    setStatus(registry, integration, "merged");
    // The durable merge already applied the result, so its pin is no longer needed. A failure to
    // delete it only keeps unreferenced objects alive; it never affects the merge itself.
    await deleteChangesetRef(options.repoPath, integrationId);
    const cleanup = await settleRetainedChangeset(options, stateDir, integrationId);
    const outcome = makeOutcome(context, {
      status: "merged",
      applied: true,
      changedPaths: result.changedPaths,
      journalId: result.journalId,
      parentRevision: result.parentRevision,
      parentGeneration: result.publishedGeneration ?? result.parentGeneration,
      recoveryActions: context.verifier.fresh ? [] : ["rerun_verification"],
      cleanup,
    });
    // A removed changeset has nothing left to persist next to; the registry holds the result.
    if (cleanup.changeset !== "removed") await saveIntegrationOutcome(stateDir, outcome);
    return outcome;
  }

  if (result.failure === "conflict") {
    setStatus(registry, integration, "conflict");
    const outcome = makeOutcome(context, {
      status: "conflict",
      failure: "conflict",
      conflictPaths: result.conflictPaths,
      parentRevision: result.parentRevision,
      parentGeneration: result.parentGeneration,
      recoveryActions: RETRYABLE,
    });
    await saveIntegrationOutcome(stateDir, outcome);
    return outcome;
  }

  setStatus(registry, integration, "failed");
  const outcome = makeOutcome(context, {
    status: "failed",
    failure: "publish_failed",
    journalId: result.journalId,
    parentRevision: result.parentRevision,
    parentGeneration: result.parentGeneration,
    recoveryActions:
      result.journalId === null ? RETRYABLE : ["inspect", "recover_interrupted", "discard"],
  });
  await saveIntegrationOutcome(stateDir, outcome);
  return outcome;
}

/** Drop the retained changeset after durable success when retention is disabled. */
async function settleRetainedChangeset(
  options: IntegrateResultOptions,
  stateDir: string,
  integrationId: string,
): Promise<IntegrationOutcome["cleanup"]> {
  if (options.config.retention.keepChangesets) {
    return { changeset: "retained", workspace: "retained" };
  }
  try {
    const removed = await removeChangesetRecord(stateDir, integrationId);
    return { changeset: removed ? "removed" : "not_created", workspace: "retained" };
  } catch {
    // The durable application already happened; a failed cleanup keeps the record for review.
    return { changeset: "retained", workspace: "retained" };
  }
}

export interface RetryIntegrationOptions {
  registry: Registry;
  config: WorkspaceConfig;
  integrationId: string;
  stateDir?: string;
  lockTimeoutMs?: number;
  parentMidTurn?: boolean;
  verifier?: VerifierFreshness | null;
  hooks?: ReconcileHooks;
}

/** Re-attempt a retained changeset, for example after the parent resolved its own conflict. */
export async function retryIntegration(
  options: RetryIntegrationOptions,
): Promise<IntegrationOutcome> {
  const stateDir = options.stateDir ?? defaultStateDir();
  const integration = options.registry.integrations.get(options.integrationId);
  if (integration === null) {
    throw new Error(`integration not found: ${options.integrationId}`);
  }
  if (integration.status === "merged" || integration.status === "discarded") {
    throw new InvalidIntegrationStateError(
      options.integrationId,
      integration.status,
      "the integration already reached a terminal state",
    );
  }
  const record = await loadChangesetRecord(stateDir, options.integrationId);
  if (record === null) {
    throw new MissingChangesetError(options.integrationId);
  }
  options.registry.integrations.setStatus(options.integrationId, "pending");
  return integrateResult({
    registry: options.registry,
    config: options.config,
    integrationId: options.integrationId,
    repoPath: record.repoPath,
    parentWorkspaceId: record.parentWorkspaceId,
    changeset: record.descriptor,
    stateDir,
    ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    ...(options.parentMidTurn === undefined ? {} : { parentMidTurn: options.parentMidTurn }),
    verifier: options.verifier ?? record.verifier ?? NOT_FRESH,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
  });
}

export interface DiscardChangesetOptions {
  registry: Registry;
  integrationId: string;
  stateDir?: string;
  reason?: string;
}

export interface DiscardChangesetResult {
  discarded: boolean;
  /** Whether a retained changeset directory was removed by this call. */
  changesetRemoved: boolean;
  integration: IntegrationRecord | null;
}

/** Explicitly drop a changeset and its retained recovery data. */
export async function discardChangeset(
  options: DiscardChangesetOptions,
): Promise<DiscardChangesetResult> {
  const stateDir = options.stateDir ?? defaultStateDir();
  // Read before the record goes away: it names the repository holding the pin.
  const record = await loadChangesetRecord(stateDir, options.integrationId);
  const removed = await removeChangesetRecord(stateDir, options.integrationId);
  const integration = options.registry.integrations.get(options.integrationId);
  // Dropping the retained data drops its pin as well; nothing keeps the result trees alive.
  const repoPath =
    record?.repoPath ??
    (integration === null
      ? null
      : (options.registry.workspaces.get(integration.workspaceId)?.path ?? null));
  if (repoPath !== null) await deleteChangesetRef(repoPath, options.integrationId);
  if (integration === null) {
    return { discarded: false, changesetRemoved: removed, integration: null };
  }
  if (integration.status !== "discarded") {
    options.registry.integrations.setStatus(integration.id, "discarded");
    if (integration.delegationId !== null) {
      options.registry.delegations.setIntegrationStatus(integration.delegationId, "discarded");
    }
  }
  const updated = options.registry.integrations.get(integration.id) ?? integration;
  return { discarded: true, changesetRemoved: removed, integration: updated };
}

export interface InspectChangesetOptions {
  registry: Registry;
  integrationId: string;
  stateDir?: string;
}

export interface InspectChangesetResult {
  integration: IntegrationRecord;
  changeset: ChangesetRecord | null;
  outcome: IntegrationOutcome | null;
  /** Whether the retained changeset directory still exists. */
  retained: boolean;
  directory: string;
  /** Paths the retained changeset would touch. */
  changedPaths: string[];
}

/** Read-only view of a changeset, its last outcome and its recovery data. */
export async function inspectChangeset(
  options: InspectChangesetOptions,
): Promise<InspectChangesetResult> {
  const stateDir = options.stateDir ?? defaultStateDir();
  const integration = options.registry.integrations.get(options.integrationId);
  if (integration === null) {
    throw new Error(`integration not found: ${options.integrationId}`);
  }
  const changeset = await loadChangesetRecord(stateDir, options.integrationId);
  const outcome = await loadIntegrationOutcome(stateDir, options.integrationId);
  return {
    integration,
    changeset,
    outcome,
    retained: changeset !== null,
    directory: changesetDirectory(stateDir, options.integrationId),
    changedPaths: changeset === null ? [] : deltaPathsOf(changeset.descriptor.changes),
  };
}
