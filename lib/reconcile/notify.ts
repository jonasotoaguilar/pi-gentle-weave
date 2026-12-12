/**
 * Integration notifications.
 *
 * The payload is separate from the native task completion text: it only describes the
 * integration (files, conflicts, identity, cleanup, verifier freshness) and carries a
 * deterministic coalescing key so identical events never wake the agent twice.
 */

import { createHash } from "node:crypto";
import type { DelegationId, IntegrationId, IntegrationStatus, WorkspaceId } from "../types.ts";
import type { IntegrationOutcome, RecoveryAction, VerifierFreshness } from "./types.ts";

export interface IntegrationNotification {
  /** Deterministic id of this event. */
  eventId: string;
  /** Identical events (same status, files and revision) share it and coalesce. */
  coalesceKey: string;
  integrationId: IntegrationId;
  parentWorkspaceId: WorkspaceId;
  delegationId: DelegationId | null;
  taskId: string | null;
  attemptId: string | null;
  status: IntegrationStatus;
  applied: boolean;
  files: { changed: string[]; conflicts: string[] };
  identity: {
    snapshotId: string | null;
    sourceRevision: string | null;
    targetRevision: string | null;
    parentRevision: string | null;
  };
  cleanup: IntegrationOutcome["cleanup"];
  verifier: VerifierFreshness;
  recoveryActions: RecoveryAction[];
  /** One line about the integration only; never a restatement of task completion. */
  summary: string;
}

function summaryFor(outcome: IntegrationOutcome): string {
  const changed = outcome.changedPaths.length;
  const conflicts = [...outcome.conflictPaths].sort();
  switch (outcome.status) {
    case "merged":
      return changed === 0
        ? "no file changes to integrate"
        : `integrated ${changed} file${changed === 1 ? "" : "s"}`;
    case "conflict":
      return `conflict in ${conflicts.length} file${conflicts.length === 1 ? "" : "s"}: ${conflicts.join(", ")}`;
    case "pending":
      return changed === 0
        ? "changeset retained, awaiting a decision"
        : `${changed} file${changed === 1 ? "" : "s"} retained, awaiting integrate or discard`;
    case "integrating":
      return "integration in progress";
    case "discarded":
      return "changeset discarded";
    case "failed":
      return changed === 0
        ? `integration failed${outcome.failure === null ? "" : ` (${outcome.failure})`}`
        : `integration failed after ${changed} file${changed === 1 ? "" : "s"} (${outcome.failure ?? "unknown"})`;
    default:
      return "nothing to integrate";
  }
}

/**
 * Build the coalescable notification payload for an integration result.
 *
 * Throws for the one state the product must never report: `merged` without durable application.
 */
export function notificationFor(outcome: IntegrationOutcome): IntegrationNotification {
  if (outcome.status === "merged" && !outcome.applied) {
    throw new Error(
      `integration ${outcome.integrationId} is reported as merged before durable application`,
    );
  }

  const changed = [...outcome.changedPaths].sort();
  const conflicts = [...outcome.conflictPaths].sort();
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        outcome.status,
        outcome.applied,
        changed,
        conflicts,
        outcome.sourceRevision,
        outcome.targetRevision,
      ]),
    )
    .digest("hex")
    .slice(0, 16);

  return {
    eventId: `${outcome.integrationId}:${digest}`,
    coalesceKey: `${outcome.parentWorkspaceId}:${outcome.integrationId}:${outcome.status}:${digest}`,
    integrationId: outcome.integrationId,
    parentWorkspaceId: outcome.parentWorkspaceId,
    delegationId: outcome.delegationId,
    taskId: outcome.taskId,
    attemptId: outcome.attemptId,
    status: outcome.status,
    applied: outcome.applied,
    files: { changed, conflicts },
    identity: {
      snapshotId: outcome.snapshotId,
      sourceRevision: outcome.sourceRevision,
      targetRevision: outcome.targetRevision,
      parentRevision: outcome.parentRevision,
    },
    cleanup: outcome.cleanup,
    verifier: outcome.verifier,
    recoveryActions: [...outcome.recoveryActions],
    summary: summaryFor(outcome),
  };
}
