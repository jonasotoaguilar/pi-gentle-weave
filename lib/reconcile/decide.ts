/**
 * The parent's decision over a retained result: inspect, integrate or discard.
 *
 * Retention (`retain.ts`) only captured and stored the delta. These are the three decisions the
 * parent agent makes afterwards, over one integration id:
 *
 * - `inspect` reports files, the retained child path, the base snapshot, the status and the
 *   recovery actions, and changes nothing.
 * - `integrate` reconciles the retained changeset into the worktree the child was born from
 *   (S19: the delegation parent, not "some worktree"), as uncommitted staged/unstaged changes,
 *   and never commits (S15). Only a durable success removes the child and its snapshot ref (S16).
 * - `discard` drops the retained changeset and removes the child and its snapshot ref (S16).
 *
 * A conflict, a failure or an unmet precondition leaves the child, the changeset and the snapshot
 * ref intact and reports the recovery actions. Both decisions are idempotent: a repeated call on
 * an already decided integration reports the recorded outcome and removes nothing twice.
 *
 * A durable merge is never reported as an error. Once the parent tree holds the result and the
 * outcome is persisted `merged`, a refused child removal only keeps the child and says why
 * (`childRetainedReason`); a later decision over the same integration retries that cleanup.
 */

import { stat } from "node:fs/promises";
import type { WorkspaceConfig } from "../config.ts";
import { checkedOutBranch, principalBranchName } from "../git/index.ts";
import { primaryBranchRefusal } from "../guard.ts";
import {
  type ChildRemovalResult,
  childSnapshotRef,
  removeChildWorkspace,
} from "../lifecycle/child-removal.ts";
import { canonicalPath } from "../lifecycle/env.ts";
import { WorkspaceBlockedError } from "../lifecycle/errors.ts";
import type { ExecutionStatus, IntegrationRecord, Registry } from "../registry/index.ts";
import { defaultStateDir } from "../registry/index.ts";
import type {
  DelegationRecord,
  IntegrationId,
  IntegrationStatus,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import { deltaPathsOf } from "./integrate.ts";
import { withParentLock } from "./lock.ts";
import { discardChangeset, integrateResult } from "./orchestrate.ts";
import {
  changesetDirectory,
  loadChangesetRecord,
  loadIntegrationOutcome,
  saveIntegrationOutcome,
} from "./store.ts";
import {
  type IntegrationFailure,
  type IntegrationOutcome,
  MissingChangesetError,
  type ProtectedChange,
  type RecoveryAction,
  type VerifierFreshness,
} from "./types.ts";

const NOT_FRESH: VerifierFreshness = { fresh: false, revision: null };
const RETRYABLE: RecoveryAction[] = ["inspect", "retry", "discard"];

export interface InspectRetainedOptions {
  registry: Registry;
  integrationId: IntegrationId;
  stateDir?: string;
}

export interface RetainedInspection {
  integrationId: IntegrationId;
  status: IntegrationStatus;
  /** Path the result was captured from. */
  workspacePath: string | null;
  /** Whether that child worktree still exists on disk. */
  workspacePresent: boolean;
  /** Commit of the base snapshot the child was born from. */
  baseRevision: string | null;
  /** Private ref pinning that snapshot. */
  snapshotRef: string;
  files: { changed: string[]; conflicts: string[] };
  /** Whether the changeset record is still retained. */
  retained: boolean;
  changesetPath: string;
  recoveryActions: RecoveryAction[];
  applied: boolean;
  outcome: IntegrationOutcome | null;
}

export interface RetainedDecisionOptions {
  registry: Registry;
  config: WorkspaceConfig;
  integrationId: IntegrationId;
  /** Changeset store and reconciliation lock directory. Defaults to the state directory. */
  stateDir?: string;
  /** Directory of the child-removal locks. Defaults to the state directory. */
  lockDir?: string;
  lockTimeoutMs?: number;
  verifier?: VerifierFreshness | null;
}

export interface RetainedDecisionResult {
  integrationId: IntegrationId;
  action: "integrate" | "discard";
  status: IntegrationStatus;
  applied: boolean;
  changedPaths: string[];
  conflictPaths: string[];
  unexpectedChanges: ProtectedChange[];
  recoveryActions: RecoveryAction[];
  /** Child worktree this call removed; null when it stayed or was already gone. */
  removedPath: string | null;
  /** Readable reason the child worktree stayed; null when it was removed or already gone. */
  childRetainedReason: string | null;
  /** Readable refusal, when the decision was not attempted at all; null otherwise. */
  refusedReason: string | null;
  /** True when the integration was already decided and this call only reported its outcome. */
  idempotent: boolean;
  outcome: IntegrationOutcome | null;
}

/** Execution statuses of a delegation that is still writing in its child worktree. */
const IN_FLIGHT_EXECUTIONS: readonly ExecutionStatus[] = ["queued", "running"];

/**
 * Why a decision is refused while the delegation of the integration still executes.
 *
 * A continued worker resumes the child worktree of its task id: until its next completion ends the
 * attempt, the child is being written to, so nothing may be merged from it or removed under it.
 * The status reported is the integration's own: a delegation can already record a newer result
 * while this integration was decided, and promising the wrong state would be a lie.
 */
function liveDelegationRefusal(
  action: "integrate" | "discard",
  delegation: DelegationRecord,
  integration: IntegrationRecord,
  childPath: string | null,
): string {
  const where = childPath === null ? "its child worktree" : `its child worktree (${childPath})`;
  return `pi-workspaces refused this ${action} of integration ${integration.id}: delegation ${delegation.id} is still ${delegation.executionStatus} in ${where}, so nothing was merged, discarded or removed and the integration stays ${integration.status}. Decide once that attempt has finished. If it will never report a result (it was abandoned or its session ended), continue the same task again and let it finish, so a terminal result is recorded; a cancellation alone is not observed.`;
}

/**
 * The refusal of a decision whose delegation is still executing, or null when it may go ahead.
 *
 * The check runs before anything is touched, so a refused decision leaves the parent worktree, the
 * child worktree, the changeset and every ref exactly as they were.
 */
function liveDelegationRefusalFor(
  registry: Registry,
  action: "integrate" | "discard",
  integration: IntegrationRecord,
): string | null {
  const delegationId = integration.delegationId;
  if (delegationId === null) return null;
  const delegation = registry.delegations.get(delegationId);
  if (delegation === null) return null;
  if (!IN_FLIGHT_EXECUTIONS.includes(delegation.executionStatus)) return null;
  const child = registry.workspaces.get(integration.workspaceId);
  return liveDelegationRefusal(action, delegation, integration, child?.path ?? null);
}

/**
 * Take the parent's reconciliation lock, re-check the delegation and claim the decision.
 *
 * The cheap check above runs before the decision knows the worktree it locks, and a continuation
 * can mark its delegation `running` while the decision is still working on the state it read. Both
 * sides therefore serialise on the same per-parent lock: a continuation holds it while it checks
 * and marks `running`, and the decision holds it while it re-checks and writes this integration as
 * `integrating`, which is the state a continuation refuses. Only the claim sits inside the lock;
 * the merge and the removal take it again on their own (`integrate.ts`, `child-removal.ts`).
 *
 * Returns the refusal that leaves everything untouched, or null once the decision is claimed.
 */
async function claimDecision(
  options: RetainedDecisionOptions,
  action: "integrate" | "discard",
  stateDir: string,
  integration: IntegrationRecord,
  parentWorkspaceId: WorkspaceId,
): Promise<RetainedDecisionResult | null> {
  return withParentLock(
    stateDir,
    parentWorkspaceId,
    options.lockTimeoutMs,
    async (): Promise<RetainedDecisionResult | null> => {
      // The delegation and the integration are read again under the lock: a continuation that ran
      // in between wrote its status before this read.
      const current = requireIntegration(options.registry, integration.id);
      const refusal = liveDelegationRefusalFor(options.registry, action, current);
      if (refusal !== null) return refusedDecision(action, current, refusal);
      options.registry.integrations.setStatus(current.id, "integrating");
      return null;
    },
  );
}

/**
 * Undo the claim of a decision that threw before it recorded any outcome.
 *
 * A decision that failed writes nothing about the result, so leaving its own claim behind would
 * keep the integration undecidable. A decision that already recorded a status (a merge, a
 * conflict, a failed publication) keeps it: that record is the truthful one.
 */
function releaseClaim(
  registry: Registry,
  integrationId: IntegrationId,
  claimed: IntegrationStatus,
): void {
  const current = registry.integrations.get(integrationId);
  if (current === null || current.status !== "integrating") return;
  registry.integrations.setStatus(integrationId, claimed);
}

/** The result of a decision that was refused without touching anything. */
function refusedDecision(
  action: "integrate" | "discard",
  integration: IntegrationRecord,
  reason: string,
): RetainedDecisionResult {
  return {
    integrationId: integration.id,
    action,
    status: integration.status,
    applied: false,
    changedPaths: [],
    conflictPaths: [],
    unexpectedChanges: [],
    recoveryActions: recoveryActionsFor(integration.status, null),
    removedPath: null,
    childRetainedReason: null,
    refusedReason: reason,
    idempotent: false,
    outcome: null,
  };
}

async function pathExists(path: string | null): Promise<boolean> {
  if (path === null || path === "") return false;
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function requireIntegration(registry: Registry, integrationId: IntegrationId) {
  const integration = registry.integrations.get(integrationId);
  if (integration === null) {
    throw new Error(`integration not found: ${integrationId}`);
  }
  return integration;
}

function isDecided(status: IntegrationStatus): boolean {
  return status === "merged" || status === "discarded";
}

function recoveryActionsFor(
  status: IntegrationStatus,
  outcome: IntegrationOutcome | null,
): RecoveryAction[] {
  if (outcome !== null) return outcome.recoveryActions;
  if (status === "merged") return [];
  if (status === "discarded") return ["inspect"];
  return RETRYABLE;
}

/** Read-only view of one retained result and what can be done with it. */
export async function inspectRetained(
  options: InspectRetainedOptions,
): Promise<RetainedInspection> {
  const stateDir = options.stateDir ?? defaultStateDir();
  const integration = requireIntegration(options.registry, options.integrationId);
  const record = await loadChangesetRecord(stateDir, integration.id);
  const outcome = await loadIntegrationOutcome(stateDir, integration.id);
  const child = options.registry.workspaces.get(integration.workspaceId);
  const workspacePath = record?.descriptor.workspacePath ?? child?.path ?? null;
  return {
    integrationId: integration.id,
    status: integration.status,
    workspacePath,
    workspacePresent: await pathExists(workspacePath),
    baseRevision: record?.descriptor.baseRevision ?? child?.baseRevision ?? null,
    snapshotRef: childSnapshotRef(integration.workspaceId),
    files: {
      changed: record === null ? [] : deltaPathsOf(record.descriptor.changes),
      conflicts: outcome?.conflictPaths ?? [],
    },
    retained: record !== null,
    changesetPath: changesetDirectory(stateDir, integration.id),
    recoveryActions: recoveryActionsFor(integration.status, outcome),
    applied: outcome?.applied ?? false,
    outcome,
  };
}

/** The worktree the child was born from: the delegation's parent, never another one. */
function resolveParentWorkspace(
  registry: Registry,
  integrationWorkspaceId: WorkspaceId,
  delegationId: string | null,
): WorkspaceRecord {
  const delegation = delegationId === null ? null : registry.delegations.get(delegationId);
  const child = registry.workspaces.get(integrationWorkspaceId);
  const parentWorkspaceId = delegation?.parentWorkspaceId ?? child?.parentWorkspaceId ?? null;
  if (parentWorkspaceId === null) {
    throw new Error(`no parent workspace is recorded for ${integrationWorkspaceId}`);
  }
  const parent = registry.workspaces.get(parentWorkspaceId);
  if (parent === null) {
    throw new Error(`parent workspace not found: ${parentWorkspaceId}`);
  }
  return parent;
}

/**
 * Revalidate a primary-checkout parent at integrate time: switching back to the principal branch
 * (or an unreadable branch) must never accept retained changes into the protected checkout.
 */
async function primaryIntegrationRefusal(
  options: RetainedDecisionOptions,
  parent: WorkspaceRecord,
): Promise<string | null> {
  const repository = options.registry.repositories.get(parent.repositoryId);
  if (repository === null) return null;
  const [parentPath, primaryPath] = await Promise.all([
    canonicalPath(parent.path),
    canonicalPath(repository.primaryPath),
  ]);
  if (parentPath !== primaryPath) return null;
  const [branch, principal] = await Promise.all([
    checkedOutBranch(parent.path),
    principalBranchName(parent.path, options.config),
  ]);
  return primaryBranchRefusal(branch, principal);
}

/**
 * Reconcile the retained changeset into the worktree the child was born from.
 *
 * The safe-point inputs are explicit: no other writer of the parent may be in flight, but
 * `parentMidTurn` is false because the parent agent asked for this integration itself. The tool
 * call is the boundary (the parent is not mid-turn waiting on something else), so the parent's own
 * turn is not a blocker; the engine still serializes per parent and revalidates the parent
 * generation immediately before publishing. The integration never commits: successful content
 * lands as staged/unstaged parent changes and the parent decides about the commit.
 */
export async function integrateRetained(
  options: RetainedDecisionOptions,
): Promise<RetainedDecisionResult> {
  const stateDir = options.stateDir ?? defaultStateDir();
  const integration = requireIntegration(options.registry, options.integrationId);
  const refusal = liveDelegationRefusalFor(options.registry, "integrate", integration);
  if (refusal !== null) return refusedDecision("integrate", integration, refusal);
  if (isDecided(integration.status)) {
    const settlement = await settleChildAfterMerge(
      options,
      stateDir,
      integration,
      await loadIntegrationOutcome(stateDir, integration.id),
      (await loadChangesetRecord(stateDir, integration.id))?.descriptor.resultTreeHash ?? null,
    );
    return decidedFromOutcome("integrate", integration.id, integration.status, settlement);
  }
  const record = await loadChangesetRecord(stateDir, integration.id);
  if (record === null) {
    throw new MissingChangesetError(integration.id);
  }
  const parent = resolveParentWorkspace(
    options.registry,
    integration.workspaceId,
    integration.delegationId,
  );
  const branchRefusal = await primaryIntegrationRefusal(options, parent);
  if (branchRefusal !== null) {
    return refusedDecision("integrate", integration, branchRefusal);
  }

  // The cheap check above ran on the state read before the record was loaded; this one runs under
  // the parent's lock and claims the decision, so a continuation can no longer start on top of it.
  const refused = await claimDecision(options, "integrate", stateDir, integration, parent.id);
  if (refused !== null) return refused;

  let outcome: IntegrationOutcome;
  try {
    outcome = await integrateResult({
      registry: options.registry,
      config: options.config,
      integrationId: integration.id,
      repoPath: parent.path,
      parentWorkspaceId: parent.id,
      changeset: record.descriptor,
      stateDir,
      ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
      parentMidTurn: false,
      verifier: options.verifier ?? record.verifier ?? NOT_FRESH,
    });
  } catch (error) {
    releaseClaim(options.registry, integration.id, integration.status);
    throw error;
  }

  if (outcome.status !== "merged" || !outcome.applied) {
    return {
      integrationId: integration.id,
      action: "integrate",
      status: outcome.status,
      applied: false,
      changedPaths: outcome.changedPaths,
      conflictPaths: outcome.conflictPaths,
      unexpectedChanges: outcome.unexpectedChanges,
      recoveryActions: outcome.recoveryActions,
      removedPath: null,
      childRetainedReason: notAppliedReason(outcome.status, outcome.failure),
      refusedReason: null,
      idempotent: false,
      outcome,
    };
  }

  // Durable application happened: only now is the child directory disposable.
  const settlement = await settleChildAfterMerge(
    options,
    stateDir,
    integration,
    outcome,
    record.descriptor.resultTreeHash,
  );
  return {
    integrationId: integration.id,
    action: "integrate",
    status: outcome.status,
    applied: true,
    changedPaths: outcome.changedPaths,
    conflictPaths: [],
    unexpectedChanges: [],
    recoveryActions: outcome.recoveryActions,
    removedPath: settlement.removedPath,
    childRetainedReason: settlement.childRetainedReason,
    refusedReason: null,
    idempotent: false,
    outcome: settlement.outcome,
  };
}

/**
 * Drop the retained changeset and remove the child workspace with its snapshot ref.
 *
 * The child goes first: the retained record is the proof that its content is recoverable, so a
 * child whose content moved past the capture is never deleted and the whole discard fails closed
 * with the record still in place.
 */
export async function discardRetained(
  options: RetainedDecisionOptions,
): Promise<RetainedDecisionResult> {
  const stateDir = options.stateDir ?? defaultStateDir();
  const integration = requireIntegration(options.registry, options.integrationId);
  const refusal = liveDelegationRefusalFor(options.registry, "discard", integration);
  if (refusal !== null) return refusedDecision("discard", integration, refusal);
  if (isDecided(integration.status)) {
    return decidedFromOutcome("discard", integration.id, integration.status, {
      outcome: await loadIntegrationOutcome(stateDir, integration.id),
      removedPath: null,
      childRetainedReason: null,
    });
  }
  const record = await loadChangesetRecord(stateDir, integration.id);
  const parent = resolveParentWorkspace(
    options.registry,
    integration.workspaceId,
    integration.delegationId,
  );

  // The cheap check above runs before the record is loaded; this one runs under the parent's lock
  // and claims the decision as `integrating`, so a continuation cannot start while the child is
  // being removed.
  const refused = await claimDecision(options, "discard", stateDir, integration, parent.id);
  if (refused !== null) return refused;

  let removal: ChildRemovalResult;
  try {
    removal = await removeChildWorkspace({
      registry: options.registry,
      config: options.config,
      ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
      workspaceId: integration.workspaceId,
      expectedTreeHash: record?.descriptor.resultTreeHash ?? null,
      reason: "integration discarded",
    });
    await discardChangeset({
      registry: options.registry,
      integrationId: integration.id,
      stateDir,
      reason: "the parent discarded the retained result",
    });
  } catch (error) {
    releaseClaim(options.registry, integration.id, integration.status);
    throw error;
  }
  return {
    integrationId: integration.id,
    action: "discard",
    status: "discarded",
    applied: false,
    changedPaths: record === null ? [] : deltaPathsOf(record.descriptor.changes),
    conflictPaths: [],
    unexpectedChanges: [],
    recoveryActions: ["inspect"],
    removedPath: removal.removedPath,
    childRetainedReason: null,
    refusedReason: null,
    idempotent: false,
    outcome: null,
  };
}

/** What a durable merge left behind: the outcome, the removal, and why the child stayed. */
interface ChildSettlement {
  outcome: IntegrationOutcome | null;
  removedPath: string | null;
  childRetainedReason: string | null;
}

/** Readable reason a refused child removal kept the worktree (blockers carry code and detail). */
function refusalReason(error: WorkspaceBlockedError): string {
  return error.blockers.map((blocker) => `${blocker.code}: ${blocker.detail}`).join("; ");
}

/** Readable reason the child stayed because the integration was not applied. */
function notAppliedReason(status: IntegrationStatus, failure: IntegrationFailure | null): string {
  const cause = failure === null ? status : `${status} (${failure})`;
  return `the child workspace stayed because the integration did not apply: ${cause}`;
}

/**
 * Remove the child after a durable merge, or keep it with a readable reason.
 *
 * The parent tree already holds the result and the outcome is persisted `merged`, so a refused
 * removal must never surface as an error for an operation that took effect. The persisted outcome
 * is rewritten to say what actually happened to the worktree, and the cleanup stays idempotent: a
 * later decision over the same integration retries the removal and reports it.
 */
async function settleChildAfterMerge(
  options: RetainedDecisionOptions,
  stateDir: string,
  integration: IntegrationRecord,
  outcome: IntegrationOutcome | null,
  expectedTreeHash: string | null,
): Promise<ChildSettlement> {
  const workspace = options.registry.workspaces.get(integration.workspaceId);
  if (workspace === null || !(await pathExists(workspace.path))) {
    return { outcome, removedPath: null, childRetainedReason: null };
  }
  if (outcome === null) {
    return {
      outcome,
      removedPath: null,
      childRetainedReason:
        "the child workspace stayed because no recorded outcome proves a durable merge",
    };
  }
  if (outcome.status !== "merged" || !outcome.applied) {
    return {
      outcome,
      removedPath: null,
      childRetainedReason: notAppliedReason(outcome.status, outcome.failure),
    };
  }
  let removal: ChildRemovalResult;
  try {
    removal = await removeChildWorkspace({
      registry: options.registry,
      config: options.config,
      ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
      workspaceId: integration.workspaceId,
      expectedTreeHash,
      reason: "integration merged",
    });
  } catch (error) {
    if (error instanceof WorkspaceBlockedError) {
      return { outcome, removedPath: null, childRetainedReason: refusalReason(error) };
    }
    throw error;
  }
  const settled: IntegrationOutcome = {
    ...outcome,
    cleanup: { ...outcome.cleanup, workspace: "removed" },
  };
  // A dropped changeset has no directory left to update; the returned outcome still tells it.
  if (outcome.cleanup.changeset !== "removed") {
    await saveIntegrationOutcome(stateDir, settled);
  }
  return { outcome: settled, removedPath: removal.removedPath, childRetainedReason: null };
}

function decidedFromOutcome(
  action: "integrate" | "discard",
  integrationId: IntegrationId,
  status: IntegrationStatus,
  settlement: ChildSettlement,
): RetainedDecisionResult {
  const { outcome } = settlement;
  return {
    integrationId,
    action,
    status,
    applied: outcome?.applied ?? false,
    changedPaths: outcome?.changedPaths ?? [],
    conflictPaths: outcome?.conflictPaths ?? [],
    unexpectedChanges: outcome?.unexpectedChanges ?? [],
    recoveryActions: recoveryActionsFor(status, outcome),
    removedPath: settlement.removedPath,
    childRetainedReason: settlement.childRetainedReason,
    refusedReason: null,
    idempotent: true,
    outcome,
  };
}
