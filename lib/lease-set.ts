/**
 * Per-session writer-lease set (I1b; specs S1, S3, S10).
 *
 * A session has one home workspace (its bound cwd) and may additionally hold writer leases on
 * other workspaces it writes in. This module owns that set on `RuntimeState.leases`
 * (`workspaceId -> generation`); acquisition, heartbeat and release go through the registry
 * lease API (`acquireLease` / `heartbeatLease` / `releaseLease`) exactly as the single home
 * lease did, so a live or unverifiable owner refuses an extra lease the same way. Failures
 * never throw past the caller: acquisition returns `{ ok: false, reason }` naming the holder
 * when the registry says so, and renewal reports lost entries instead of raising.
 */

import {
  acquireLease,
  heartbeatLease,
  LeaseHeldError,
  processStartMarker,
  releaseLease,
} from "./registry/index.ts";
import type { LeaseBinding, RuntimeState } from "./runtime.ts";
import type { LeaseRecord } from "./types.ts";

export type AcquireExtraLeaseResult =
  | { ok: true; lease: LeaseBinding }
  | { ok: false; reason: string };

export interface LostLease {
  lease: LeaseBinding;
  reason: string;
}

export interface RenewAllLeasesResult {
  renewed: LeaseBinding[];
  lost: LostLease[];
}

export interface ReleaseAllLeasesResult {
  released: LeaseBinding[];
  failed: LostLease[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether this session holds a writer lease on `workspaceId`. */
export function holdsLease(state: RuntimeState, workspaceId: string): boolean {
  return state.leases.has(workspaceId);
}

/** The lease of the bound (home) workspace, or null when unbound or not held. */
export function homeLease(state: RuntimeState): LeaseBinding | null {
  if (state.binding.kind !== "managed") return null;
  const generation = state.leases.get(state.binding.workspace.id);
  return generation === undefined ? null : { workspaceId: state.binding.workspace.id, generation };
}

/**
 * Acquire a writer lease on another workspace through the registry lease API and record it in
 * the set. A live or unverifiable other owner refuses exactly as for the home lease; the
 * recorded set is left unchanged on failure.
 */
export function acquireExtraLease(
  state: RuntimeState,
  workspaceId: string,
): AcquireExtraLeaseResult {
  if (state.registry === null) {
    return { ok: false, reason: "the workspace registry is unavailable" };
  }
  try {
    const lease = acquireLease(
      workspaceId,
      {
        sessionId: state.sessionId,
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: state.registry.dbPath },
    );
    const binding: LeaseBinding = { workspaceId: lease.workspaceId, generation: lease.generation };
    state.leases.set(lease.workspaceId, lease.generation);
    return { ok: true, lease: binding };
  } catch (error) {
    if (error instanceof LeaseHeldError) {
      const holder: LeaseRecord = error.holder;
      return {
        ok: false,
        reason: `workspace ${holder.workspaceId} is leased by session ${holder.ownerSessionId} (pid ${holder.ownerPid})`,
      };
    }
    return { ok: false, reason: errorMessage(error) };
  }
}

/**
 * Release this session's lease on one workspace at the recorded generation, dropping its
 * entry from the set. A generation mismatch (the lease was taken or replaced since it was
 * acquired) releases nothing and keeps the entry: only the generation this attempt acquired
 * may be given back. Failures are reported as `false`, never thrown.
 */
export function releaseExtraLease(
  state: RuntimeState,
  workspaceId: string,
  generation: number,
): boolean {
  if (state.registry === null || state.leases.get(workspaceId) !== generation) return false;
  try {
    releaseLease(workspaceId, generation, { dbPath: state.registry.dbPath });
    state.leases.delete(workspaceId);
    return true;
  } catch {
    return false;
  }
}

/** Release every held lease; entries that fail stay recorded and are reported, never thrown. */
export function releaseAllLeases(state: RuntimeState): ReleaseAllLeasesResult {
  const released: LeaseBinding[] = [];
  const failed: LostLease[] = [];
  if (state.registry === null) {
    for (const [workspaceId, generation] of state.leases) {
      failed.push({
        lease: { workspaceId, generation },
        reason: "the workspace registry is unavailable",
      });
    }
    return { released, failed };
  }
  for (const [workspaceId, generation] of [...state.leases]) {
    try {
      releaseLease(workspaceId, generation, { dbPath: state.registry.dbPath });
      state.leases.delete(workspaceId);
      released.push({ workspaceId, generation });
    } catch (error) {
      failed.push({ lease: { workspaceId, generation }, reason: errorMessage(error) });
    }
  }
  return { released, failed };
}

/**
 * Heartbeat every held lease. A lost or fenced lease drops only its own entry and is reported
 * in `lost`; the remaining leases are still renewed.
 */
export function renewAllLeases(state: RuntimeState): RenewAllLeasesResult {
  const renewed: LeaseBinding[] = [];
  const lost: LostLease[] = [];
  if (state.registry === null) return { renewed, lost };
  for (const [workspaceId, generation] of [...state.leases]) {
    try {
      heartbeatLease(workspaceId, generation, { dbPath: state.registry.dbPath });
      renewed.push({ workspaceId, generation });
    } catch (error) {
      state.leases.delete(workspaceId);
      lost.push({ lease: { workspaceId, generation }, reason: errorMessage(error) });
    }
  }
  return { renewed, lost };
}
