/**
 * Continuation of a finished delegation (PRD section 5).
 *
 * A continued worker must never silently replay its earlier reads. The retained workspace is
 * resumed while any prior change is still pending, conflicted, integrating or failed; it is
 * recreated from a fresh parent snapshot only when the previous attempt is fully integrated.
 * Both cases notify the continued agent that its old reads and paths are stale.
 */

import type { IntegrationStatus } from "../types.ts";
import type { ContinuationInput, ContinuationPlan } from "./types.ts";

/** Integration states that leave nothing waiting to be applied to the parent. */
const FULLY_INTEGRATED: readonly IntegrationStatus[] = ["merged", "not_applicable", "discarded"];

/** Notice the continued agent receives: earlier reads and paths never survive a continuation. */
export function continuationNotice(
  action: "resume" | "recreate" | "unavailable",
  workspaceRoot: string | null,
): string {
  const where = workspaceRoot === null ? "this workspace" : workspaceRoot;
  if (action === "recreate") {
    return `Workspace ${where} was recreated from the parent's current state because the previous attempt was fully integrated. Earlier reads, paths and line numbers are stale: re-read every file the follow-up depends on before acting.`;
  }
  if (action === "resume") {
    return `Workspace ${where} was retained with unintegrated work. Earlier reads and file paths are stale: re-read the files the follow-up depends on before acting.`;
  }
  return `No retained workspace is available for this delegation, so earlier reads and paths are stale. Start from a freshly prepared workspace before acting.`;
}

/**
 * Decide how a finished delegation continues. Reads the registry only: workspace recreation and
 * resumption belong to the adapter and the lifecycle engine.
 */
export function continuationPlan(input: ContinuationInput): ContinuationPlan {
  const delegation = input.registry.delegations.get(input.delegationId);
  if (delegation === null) {
    return {
      delegationId: input.delegationId,
      attemptId: null,
      role: null,
      parentWorkspaceId: null,
      action: "unavailable",
      workspaceId: null,
      workspaceRoot: null,
      notice: continuationNotice("unavailable", null),
      reason: `delegation not found: ${input.delegationId}`,
    };
  }

  const prior = input.priorIntegration ?? delegation.integrationStatus;
  const childId = delegation.childWorkspaceId;
  const child = childId === null ? null : input.registry.workspaces.get(childId);
  if (child === null) {
    return {
      delegationId: delegation.id,
      attemptId: delegation.attemptId,
      role: delegation.role,
      parentWorkspaceId: delegation.parentWorkspaceId,
      action: "unavailable",
      workspaceId: null,
      workspaceRoot: null,
      notice: continuationNotice("unavailable", null),
      reason: `delegation ${delegation.id} has no isolated child workspace`,
    };
  }

  const integrated = FULLY_INTEGRATED.includes(prior);
  const action = integrated ? "recreate" : "resume";
  return {
    delegationId: delegation.id,
    attemptId: delegation.attemptId,
    role: delegation.role,
    parentWorkspaceId: delegation.parentWorkspaceId,
    action,
    workspaceId: child.id,
    workspaceRoot: child.path,
    notice: continuationNotice(action, child.path),
    reason: integrated
      ? null
      : `previous changes are ${prior}, so the retained workspace is resumed`,
  };
}
