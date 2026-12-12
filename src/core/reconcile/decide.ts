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
 */

import { stat } from "node:fs/promises";
import type { WorkspaceConfig } from "../config.ts";
import { childSnapshotRef, removeChildWorkspace } from "../lifecycle/child-removal.ts";
import type { Registry } from "../registry/index.ts";
import { defaultStateDir } from "../registry/index.ts";
import type { IntegrationId, IntegrationStatus, WorkspaceId, WorkspaceRecord } from "../types.ts";
import { deltaPathsOf } from "./integrate.ts";
import { discardChangeset, integrateResult } from "./orchestrate.ts";
import { changesetDirectory, loadChangesetRecord, loadIntegrationOutcome } from "./store.ts";
import {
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
  /** True when the integration was already decided and this call only reported its outcome. */
  idempotent: boolean;
  outcome: IntegrationOutcome | null;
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
  if (isDecided(integration.status)) {
    return decidedFromOutcome(
      "integrate",
      integration.id,
      integration.status,
      await loadIntegrationOutcome(stateDir, integration.id),
    );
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

  const outcome = await integrateResult({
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
      idempotent: false,
      outcome,
    };
  }

  // Durable application happened: only now is the child directory disposable.
  const removal = await removeChildWorkspace({
    registry: options.registry,
    config: options.config,
    ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
    workspaceId: integration.workspaceId,
    expectedTreeHash: record.descriptor.resultTreeHash,
    reason: "integration merged",
  });
  return {
    integrationId: integration.id,
    action: "integrate",
    status: outcome.status,
    applied: true,
    changedPaths: outcome.changedPaths,
    conflictPaths: [],
    unexpectedChanges: [],
    recoveryActions: outcome.recoveryActions,
    removedPath: removal.removedPath,
    idempotent: false,
    outcome,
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
  if (isDecided(integration.status)) {
    return decidedFromOutcome(
      "discard",
      integration.id,
      integration.status,
      await loadIntegrationOutcome(stateDir, integration.id),
    );
  }
  const record = await loadChangesetRecord(stateDir, integration.id);
  const removal = await removeChildWorkspace({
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
    idempotent: false,
    outcome: null,
  };
}

function decidedFromOutcome(
  action: "integrate" | "discard",
  integrationId: IntegrationId,
  status: IntegrationStatus,
  outcome: IntegrationOutcome | null,
): RetainedDecisionResult {
  return {
    integrationId,
    action,
    status,
    applied: outcome?.applied ?? false,
    changedPaths: outcome?.changedPaths ?? [],
    conflictPaths: outcome?.conflictPaths ?? [],
    unexpectedChanges: outcome?.unexpectedChanges ?? [],
    recoveryActions: recoveryActionsFor(status, outcome),
    removedPath: null,
    idempotent: true,
    outcome,
  };
}
