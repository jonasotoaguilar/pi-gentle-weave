import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { Clock, LeaseRecord, SessionId, WorkspaceId } from "../types.ts";
import { systemClock } from "../types.ts";
import { sharedDatabase, withTransaction } from "./db.ts";
import { defaultRegistryPath } from "./paths.ts";
import { isOwnerAlive } from "./process.ts";

/** Identity of the process that wants to write to a workspace. */
export interface LeaseOwner {
  sessionId: SessionId;
  pid: number;
  /** Process start marker, so a reused pid is not mistaken for the same owner. */
  startMarker: string | null;
}

export interface LeaseOptions {
  /** Registry database holding the leases. Defaults to the state directory. */
  dbPath?: string;
  clock?: Clock;
}

/** Thrown when a live owner (or a different live process) already holds the lease. */
export class LeaseHeldError extends Error {
  readonly holder: LeaseRecord;

  constructor(holder: LeaseRecord) {
    super(
      `workspace ${holder.workspaceId} is leased by session ${holder.ownerSessionId} (pid ${holder.ownerPid})`,
    );
    this.name = "LeaseHeldError";
    this.holder = holder;
  }
}

/** Thrown when a caller acts on a lease generation that is no longer current. */
export class StaleFenceError extends Error {
  readonly workspaceId: WorkspaceId;
  readonly generation: number;
  readonly current: number | null;

  constructor(workspaceId: WorkspaceId, generation: number, current: number | null) {
    super(
      current === null
        ? `no lease is held for workspace ${workspaceId} (expected generation ${generation})`
        : `lease for workspace ${workspaceId} is at generation ${current}, not ${generation}`,
    );
    this.name = "StaleFenceError";
    this.workspaceId = workspaceId;
    this.generation = generation;
    this.current = current;
  }
}

type Row = Record<string, SQLOutputValue>;

function text(value: SQLOutputValue | undefined): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function integer(value: SQLOutputValue | undefined): number {
  return Number(value ?? 0);
}

function mapLease(row: Row): LeaseRecord {
  return {
    workspaceId: text(row.workspace_id),
    ownerSessionId: text(row.owner_session_id),
    ownerPid: integer(row.owner_pid),
    ownerStartMarker: typeof row.owner_start_marker === "string" ? row.owner_start_marker : null,
    generation: integer(row.generation),
    acquiredAt: integer(row.acquired_at),
    heartbeatAt: integer(row.heartbeat_at),
  };
}

function resolveDb(options: LeaseOptions): DatabaseSync {
  return sharedDatabase(options.dbPath ?? defaultRegistryPath());
}

function now(options: LeaseOptions): number {
  return (options.clock ?? systemClock).now();
}

function readLease(db: DatabaseSync, workspaceId: WorkspaceId): LeaseRecord | null {
  const row = db.prepare("SELECT * FROM leases WHERE workspace_id = ?").get(workspaceId) as
    | Row
    | undefined;
  return row === undefined ? null : mapLease(row);
}

function readFenceGeneration(db: DatabaseSync, workspaceId: WorkspaceId): number {
  const row = db
    .prepare("SELECT generation FROM lease_fences WHERE workspace_id = ?")
    .get(workspaceId) as Row | undefined;
  return Number(row?.generation ?? 0);
}

function sameOwner(lease: LeaseRecord, owner: LeaseOwner): boolean {
  return (
    lease.ownerSessionId === owner.sessionId &&
    lease.ownerPid === owner.pid &&
    (lease.ownerStartMarker ?? null) === (owner.startMarker ?? null)
  );
}

/**
 * Acquire the writer lease of a workspace.
 *
 * The lease is refused while a live owner holds it. A dead owner (verified through the operating
 * system, not elapsed time) is replaced with a new, higher fencing generation. The same owner
 * re-entering keeps its generation.
 */
export function acquireLease(
  workspaceId: WorkspaceId,
  owner: LeaseOwner,
  options: LeaseOptions = {},
): LeaseRecord {
  const db = resolveDb(options);
  return withTransaction(db, () => {
    const existing = readLease(db, workspaceId);
    if (
      existing !== null &&
      isOwnerAlive({
        pid: existing.ownerPid,
        startMarker: existing.ownerStartMarker,
      })
    ) {
      if (sameOwner(existing, owner)) return existing;
      throw new LeaseHeldError(existing);
    }

    const generation =
      Math.max(existing?.generation ?? 0, readFenceGeneration(db, workspaceId)) + 1;
    return writeLease(db, workspaceId, owner, generation, now(options));
  });
}

/** Write the lease row and bump the fence so any earlier generation stops being valid. */
function writeLease(
  db: DatabaseSync,
  workspaceId: WorkspaceId,
  owner: LeaseOwner,
  generation: number,
  at: number,
): LeaseRecord {
  db.prepare(
    `INSERT INTO leases (workspace_id, owner_session_id, owner_pid, owner_start_marker,
       generation, acquired_at, heartbeat_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET
       owner_session_id = excluded.owner_session_id,
       owner_pid = excluded.owner_pid,
       owner_start_marker = excluded.owner_start_marker,
       generation = excluded.generation,
       acquired_at = excluded.acquired_at,
       heartbeat_at = excluded.heartbeat_at`,
  ).run(workspaceId, owner.sessionId, owner.pid, owner.startMarker, generation, at, at);
  db.prepare(
    `INSERT INTO lease_fences (workspace_id, generation) VALUES (?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET generation = excluded.generation`,
  ).run(workspaceId, generation);
  return {
    workspaceId,
    ownerSessionId: owner.sessionId,
    ownerPid: owner.pid,
    ownerStartMarker: owner.startMarker,
    generation,
    acquiredAt: at,
    heartbeatAt: at,
  };
}

/**
 * Hand a held lease to another owner in one transaction (specs S1, S3): the owner swap and the new
 * fencing generation land together, so the workspace is never unowned between them and no writer
 * can slip into the gap. The caller names the owner it expects to displace, so a takeover that
 * already happened is refused with `StaleFenceError` instead of being overwritten. Liveness is
 * deliberately not consulted: the point is to hand a workspace from a session to its successor.
 */
export function transferLease(
  workspaceId: WorkspaceId,
  expectedOwnerSessionId: SessionId,
  owner: LeaseOwner,
  options: LeaseOptions = {},
): LeaseRecord {
  const db = resolveDb(options);
  return withTransaction(db, () => {
    const existing = readLease(db, workspaceId);
    if (existing === null || existing.ownerSessionId !== expectedOwnerSessionId) {
      throw new StaleFenceError(
        workspaceId,
        existing?.generation ?? 0,
        existing?.generation ?? null,
      );
    }
    const generation = Math.max(existing.generation, readFenceGeneration(db, workspaceId)) + 1;
    return writeLease(db, workspaceId, owner, generation, now(options));
  });
}

/**
 * Take the lease away from its current owner, whatever its liveness: the explicit human
 * takeover the panel offers when the holder reports itself idle. The recorded owner must be the
 * one the caller means to displace, so two takeovers cannot both win, and the new generation is
 * above the previous one, so the displaced session's next heartbeat or write hits
 * `StaleFenceError` instead of writing behind the new holder. Nothing is deleted behind a live
 * process's back: it keeps its own state and simply loses the right to write.
 */
export function takeLease(
  workspaceId: WorkspaceId,
  owner: LeaseOwner,
  expectedOwnerSessionId: SessionId,
  options: LeaseOptions = {},
): LeaseRecord {
  const db = resolveDb(options);
  return withTransaction(db, () => {
    const existing = readLease(db, workspaceId);
    if (existing === null) throw new StaleFenceError(workspaceId, 0, null);
    if (existing.ownerSessionId !== expectedOwnerSessionId) {
      throw new StaleFenceError(workspaceId, existing.generation, existing.generation);
    }
    const generation = Math.max(existing.generation, readFenceGeneration(db, workspaceId)) + 1;
    return writeLease(db, workspaceId, owner, generation, now(options));
  });
}

function requireCurrent(
  db: DatabaseSync,
  workspaceId: WorkspaceId,
  generation: number,
): LeaseRecord {
  const existing = readLease(db, workspaceId);
  if (existing === null || existing.generation !== generation) {
    throw new StaleFenceError(workspaceId, generation, existing?.generation ?? null);
  }
  return existing;
}

/** Refresh the liveness timestamp of a held lease. */
export function heartbeatLease(
  workspaceId: WorkspaceId,
  generation: number,
  options: LeaseOptions = {},
): LeaseRecord {
  const db = resolveDb(options);
  return withTransaction(db, () => {
    requireCurrent(db, workspaceId, generation);
    const at = now(options);
    db.prepare("UPDATE leases SET heartbeat_at = ? WHERE workspace_id = ? AND generation = ?").run(
      at,
      workspaceId,
      generation,
    );
    return { ...requireCurrent(db, workspaceId, generation), heartbeatAt: at };
  });
}

/** Release a lease owned by this generation. A stale generation is rejected, not ignored. */
export function releaseLease(
  workspaceId: WorkspaceId,
  generation: number,
  options: LeaseOptions = {},
): void {
  const db = resolveDb(options);
  withTransaction(db, () => {
    requireCurrent(db, workspaceId, generation);
    db.prepare("DELETE FROM leases WHERE workspace_id = ? AND generation = ?").run(
      workspaceId,
      generation,
    );
  });
}

/** Fail unless `generation` is the current fencing generation of the workspace. */
export function assertFence(
  workspaceId: WorkspaceId,
  generation: number,
  options: LeaseOptions = {},
): void {
  requireCurrent(resolveDb(options), workspaceId, generation);
}

/** Current lease of a workspace, if any. */
export function getLease(workspaceId: WorkspaceId, options: LeaseOptions = {}): LeaseRecord | null {
  return readLease(resolveDb(options), workspaceId);
}
