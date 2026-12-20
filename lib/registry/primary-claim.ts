import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { Clock, RepositoryId, SessionId } from "../types.ts";
import { systemClock } from "../types.ts";
import { sharedDatabase, withTransaction } from "./db.ts";
import { defaultRegistryPath } from "./paths.ts";
import { isOwnerAlive } from "./process.ts";

/** Identity of the process claiming the primary checkout of a repository. */
export interface PrimaryClaimOwner {
  sessionId: SessionId;
  pid: number;
  /** Process start marker, so a reused pid is not mistaken for the same owner. */
  startMarker: string | null;
}

export interface PrimaryClaimOptions {
  /** Registry database holding the claims. Defaults to the state directory. */
  dbPath?: string;
  clock?: Clock;
}

export interface PrimaryClaimRecord {
  repositoryId: RepositoryId;
  sessionId: SessionId;
  ownerPid: number;
  /** Process start marker (e.g. /proc start time) used to detect PID reuse. */
  ownerStartMarker: string | null;
  /** Branch the primary checkout was moved to by the claiming session, if any. */
  branch: string | null;
  /** Monotonic fencing generation, incremented when a dead owner's claim is replaced. */
  generation: number;
  acquiredAt: number;
  updatedAt: number;
}

type Row = Record<string, SQLOutputValue>;

function text(value: SQLOutputValue | undefined): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function integer(value: SQLOutputValue | undefined): number {
  return Number(value ?? 0);
}

function mapClaim(row: Row): PrimaryClaimRecord {
  return {
    repositoryId: text(row.repository_id),
    sessionId: text(row.session_id),
    ownerPid: integer(row.owner_pid),
    ownerStartMarker: typeof row.owner_start_marker === "string" ? row.owner_start_marker : null,
    branch: typeof row.branch === "string" ? row.branch : null,
    generation: integer(row.generation),
    acquiredAt: integer(row.acquired_at),
    updatedAt: integer(row.updated_at),
  };
}

function resolveDb(options: PrimaryClaimOptions): DatabaseSync {
  return sharedDatabase(options.dbPath ?? defaultRegistryPath());
}

function now(options: PrimaryClaimOptions): number {
  return (options.clock ?? systemClock).now();
}

function readClaim(db: DatabaseSync, repositoryId: RepositoryId): PrimaryClaimRecord | null {
  const row = db.prepare("SELECT * FROM primary_claims WHERE repository_id = ?").get(repositoryId) as
    | Row
    | undefined;
  return row === undefined ? null : mapClaim(row);
}

function sameOwner(claim: PrimaryClaimRecord, owner: PrimaryClaimOwner): boolean {
  return (
    claim.sessionId === owner.sessionId &&
    claim.ownerPid === owner.pid &&
    (claim.ownerStartMarker ?? null) === (owner.startMarker ?? null)
  );
}

/** Current primary-checkout claim of a repository, if any. */
export function getPrimaryClaim(
  repositoryId: RepositoryId,
  options: PrimaryClaimOptions = {},
): PrimaryClaimRecord | null {
  return readClaim(resolveDb(options), repositoryId);
}

/**
 * Claim the primary checkout of a repository for writing.
 *
 * Atomic across processes: the read-check-write runs inside one immediate transaction. The
 * same owner re-entering keeps its generation (and updates the branch when one is provided);
 * a live other owner keeps the claim unchanged and `acquired` is false; a dead owner is
 * replaced with the next fencing generation.
 */
export function acquirePrimaryClaim(
  input: {
    repositoryId: RepositoryId;
    owner: PrimaryClaimOwner;
    branch?: string | null;
  },
  options: PrimaryClaimOptions = {},
): { claim: PrimaryClaimRecord; acquired: boolean } {
  const db = resolveDb(options);
  return withTransaction(db, () => {
    const existing = readClaim(db, input.repositoryId);
    const at = now(options);

    if (existing === null) {
      const claim: PrimaryClaimRecord = {
        repositoryId: input.repositoryId,
        sessionId: input.owner.sessionId,
        ownerPid: input.owner.pid,
        ownerStartMarker: input.owner.startMarker,
        branch: input.branch ?? null,
        generation: 1,
        acquiredAt: at,
        updatedAt: at,
      };
      writeClaim(db, claim);
      return { claim, acquired: true };
    }

    if (sameOwner(existing, input.owner)) {
      const claim: PrimaryClaimRecord = {
        ...existing,
        branch: input.branch !== undefined ? input.branch : existing.branch,
        updatedAt: at,
      };
      db.prepare(
        "UPDATE primary_claims SET branch = ?, updated_at = ? WHERE repository_id = ?",
      ).run(claim.branch, claim.updatedAt, claim.repositoryId);
      return { claim, acquired: true };
    }

    if (
      isOwnerAlive({ pid: existing.ownerPid, startMarker: existing.ownerStartMarker })
    ) {
      return { claim: existing, acquired: false };
    }

    const claim: PrimaryClaimRecord = {
      repositoryId: input.repositoryId,
      sessionId: input.owner.sessionId,
      ownerPid: input.owner.pid,
      ownerStartMarker: input.owner.startMarker,
      branch: input.branch ?? null,
      generation: existing.generation + 1,
      acquiredAt: at,
      updatedAt: at,
    };
    writeClaim(db, claim);
    return { claim, acquired: true };
  });
}

/** Write the claim row, replacing any previous owner's row. */
function writeClaim(db: DatabaseSync, claim: PrimaryClaimRecord): void {
  db.prepare(
    `INSERT INTO primary_claims (repository_id, session_id, owner_pid, owner_start_marker,
       branch, generation, acquired_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repository_id) DO UPDATE SET
       session_id = excluded.session_id,
       owner_pid = excluded.owner_pid,
       owner_start_marker = excluded.owner_start_marker,
       branch = excluded.branch,
       generation = excluded.generation,
       acquired_at = excluded.acquired_at,
       updated_at = excluded.updated_at`,
  ).run(
    claim.repositoryId,
    claim.sessionId,
    claim.ownerPid,
    claim.ownerStartMarker,
    claim.branch,
    claim.generation,
    claim.acquiredAt,
    claim.updatedAt,
  );
}

/**
 * Release the primary-checkout claim of a repository, but only for its owning session.
 * A non-owner release leaves the claim untouched and returns null.
 */
export function releasePrimaryClaim(
  input: { repositoryId: RepositoryId; sessionId: SessionId },
  options: PrimaryClaimOptions = {},
): PrimaryClaimRecord | null {
  const db = resolveDb(options);
  return withTransaction(db, () => {
    const existing = readClaim(db, input.repositoryId);
    if (existing === null || existing.sessionId !== input.sessionId) return null;
    db.prepare("DELETE FROM primary_claims WHERE repository_id = ? AND session_id = ?").run(
      input.repositoryId,
      input.sessionId,
    );
    return existing;
  });
}
