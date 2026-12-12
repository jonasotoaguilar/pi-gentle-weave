/**
 * Safe-point scheduling.
 *
 * An integration may only publish while no writer is in flight and the parent is not mid-turn.
 * A worker that finishes earlier stays `integration_pending` instead of forcing the parent to
 * wake up.
 */

import {
  getLease,
  type IntegrationRecord,
  isOwnerAlive,
  type Registry,
} from "../registry/index.ts";
import type { IntegrationId, WorkspaceId } from "../types.ts";
import { InvalidIntegrationStateError } from "./types.ts";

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

export interface SafePointQuery {
  registry: Registry;
  parentWorkspaceId: WorkspaceId;
  /** Runtime fact owned by the Pi integration: whether the parent session is inside a turn. */
  parentMidTurn?: boolean;
}

/** Everything that makes the parent unsafe to publish into right now. */
export async function safePointBlockers(query: SafePointQuery): Promise<SafePointBlocker[]> {
  const { registry, parentWorkspaceId } = query;
  const blockers: SafePointBlocker[] = [];

  const parent = registry.workspaces.get(parentWorkspaceId);
  if (parent === null) {
    blockers.push({ kind: "parent_missing", id: parentWorkspaceId });
    return blockers;
  }
  if (query.parentMidTurn === true) {
    blockers.push({ kind: "parent_mid_turn", id: parentWorkspaceId });
  }

  for (const delegation of registry.delegations.list({ parentWorkspaceId })) {
    if (delegation.executionStatus === "queued" || delegation.executionStatus === "running") {
      blockers.push({ kind: "in_flight_writer", id: delegation.id });
    }
    const childId = delegation.childWorkspaceId;
    if (childId === null) continue;
    const lease = getLease(childId, { dbPath: registry.dbPath });
    if (
      lease !== null &&
      isOwnerAlive({ pid: lease.ownerPid, startMarker: lease.ownerStartMarker })
    ) {
      blockers.push({ kind: "live_writer_lease", id: delegation.id });
    }
  }

  return blockers;
}

/** Whether the parent is at a safe integration point. */
export async function isSafeIntegrationPoint(query: SafePointQuery): Promise<boolean> {
  return (await safePointBlockers(query)).length === 0;
}

export interface QueueForSafePointOptions {
  registry: Registry;
  integrationId: IntegrationId;
  /** Defaults to the parent recorded on the delegation or the child workspace. */
  parentWorkspaceId?: WorkspaceId;
  parentMidTurn?: boolean;
}

export interface SafePointQueueResult {
  /** True when the integration stays pending until a later safe point. */
  queued: boolean;
  safe: boolean;
  /** "safe", or the blocker kind that keeps the integration waiting. */
  reason: string;
  integration: IntegrationRecord;
}

/**
 * Leave a completed worker `integration_pending` when the parent is not safe to update.
 * Terminal states (`merged`, `discarded`) are never downgraded.
 */
export async function queueForSafePoint(
  options: QueueForSafePointOptions,
): Promise<SafePointQueueResult> {
  const { registry, integrationId } = options;
  const integration = registry.integrations.get(integrationId);
  if (integration === null) {
    throw new Error(`integration not found: ${integrationId}`);
  }
  const parentWorkspaceId =
    options.parentWorkspaceId ?? resolveParentWorkspaceId(registry, integration);
  const blockers = await safePointBlockers({
    registry,
    parentWorkspaceId,
    ...(options.parentMidTurn === undefined ? {} : { parentMidTurn: options.parentMidTurn }),
  });

  if (blockers.length === 0) {
    return { queued: false, safe: true, reason: "safe", integration };
  }
  const reason = blockers[0]?.kind ?? "unknown";
  // Terminal states are never downgraded, and a live run owns its `integrating` record.
  if (
    integration.status === "merged" ||
    integration.status === "discarded" ||
    integration.status === "integrating"
  ) {
    return { queued: false, safe: false, reason, integration };
  }

  const queued =
    integration.status === "pending"
      ? integration
      : registry.integrations.setStatus(integrationId, "pending");
  if (integration.delegationId !== null) {
    registry.delegations.setIntegrationStatus(integration.delegationId, "pending");
  }
  return { queued: true, safe: false, reason, integration: queued };
}

function resolveParentWorkspaceId(registry: Registry, integration: IntegrationRecord): WorkspaceId {
  if (integration.delegationId !== null) {
    const delegation = registry.delegations.get(integration.delegationId);
    if (delegation !== null) return delegation.parentWorkspaceId;
  }
  const workspace = registry.workspaces.get(integration.workspaceId);
  if (workspace?.parentWorkspaceId != null) return workspace.parentWorkspaceId;
  throw new InvalidIntegrationStateError(
    integration.id,
    integration.status,
    "no parent workspace could be resolved",
  );
}
