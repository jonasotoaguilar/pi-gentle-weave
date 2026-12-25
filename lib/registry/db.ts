import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** How long SQLite waits for a competing writer before reporting a busy database. */
const BUSY_TIMEOUT_MS = 5_000;

/** Open (and if needed create) a SQLite database with the settings every registry connection needs. */
export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath, { timeout: BUSY_TIMEOUT_MS });
  if (dbPath !== ":memory:") {
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        chmodSync(file, 0o600);
      } catch {
        // The file may not exist yet, or the filesystem may not support chmod.
      }
    }
  }
  // WAL keeps readers non-blocking; the busy timeout makes concurrent writers queue instead of
  // failing; foreign keys keep the registry consistent when rows are removed.
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

const sharedConnections = new Map<string, DatabaseSync>();

/**
 * A process-wide connection for callers that only have a database path (leases). Reusing the
 * connection avoids reopening the file on every heartbeat.
 */
export function sharedDatabase(dbPath: string): DatabaseSync {
  const existing = sharedConnections.get(dbPath);
  if (existing !== undefined) return existing;
  const db = openDatabase(dbPath);
  sharedConnections.set(dbPath, db);
  return db;
}

/**
 * Run `fn` inside an immediate write transaction.
 *
 * `BEGIN IMMEDIATE` takes the write lock up front, so two processes cannot both read-then-write
 * the same row without contending. Nested calls join the outer transaction.
 */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction may already be gone; the original error is the useful one.
    }
    throw error;
  }
}
