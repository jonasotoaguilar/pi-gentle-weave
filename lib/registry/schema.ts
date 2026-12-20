import type { DatabaseSync } from "node:sqlite";
import { withTransaction } from "./db.ts";
import { sleepSync } from "./sleep.ts";

/**
 * Schema version of the registry, tracked in `PRAGMA user_version`.
 *
 * Every entry in MIGRATIONS upgrades exactly one version, so migrations are applied in order and
 * a partially migrated database is rolled back to its previous version.
 */
export const SCHEMA_VERSION = 6;

const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE repositories (
    id TEXT PRIMARY KEY,
    common_dir TEXT NOT NULL UNIQUE,
    primary_path TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    provenance TEXT NOT NULL,
    lifecycle TEXT NOT NULL,
    creation_state TEXT NOT NULL,
    display_name TEXT NOT NULL,
    naming_source TEXT NOT NULL,
    path TEXT NOT NULL,
    previous_paths TEXT NOT NULL DEFAULT '[]',
    branch TEXT,
    base_revision TEXT,
    recovery_revision TEXT,
    git_admin_dir TEXT,
    primary_odd TEXT,
    associated_odds TEXT NOT NULL DEFAULT '[]',
    active_odd TEXT,
    parent_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    pending_move TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL
  );
  CREATE INDEX workspaces_by_repository ON workspaces(repository_id);
  CREATE INDEX workspaces_by_creation_state ON workspaces(creation_state);
  CREATE INDEX workspaces_by_lifecycle ON workspaces(lifecycle);
  CREATE INDEX workspaces_by_parent ON workspaces(parent_workspace_id);

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
    file TEXT,
    name TEXT,
    identity TEXT NOT NULL,
    intended_title TEXT,
    meaningful INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL
  );

  CREATE TABLE session_workspaces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    cwd TEXT NOT NULL,
    associated_at INTEGER NOT NULL
  );
  CREATE INDEX session_workspaces_by_session ON session_workspaces(session_id, associated_at);
  CREATE INDEX session_workspaces_by_workspace ON session_workspaces(workspace_id, associated_at);

  CREATE TABLE snapshots (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    tree_hash TEXT NOT NULL,
    commit_hash TEXT NOT NULL,
    head_revision TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX snapshots_by_workspace ON snapshots(workspace_id, created_at);

  CREATE TABLE delegations (
    id TEXT PRIMARY KEY,
    attempt_id TEXT NOT NULL,
    task_id TEXT,
    role TEXT NOT NULL,
    parent_workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    child_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
    base_snapshot_id TEXT REFERENCES snapshots(id) ON DELETE SET NULL,
    execution_status TEXT NOT NULL,
    integration_status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX delegations_by_task_id ON delegations(task_id) WHERE task_id IS NOT NULL;
  CREATE INDEX delegations_by_parent ON delegations(parent_workspace_id);

  CREATE TABLE integrations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    delegation_id TEXT REFERENCES delegations(id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    source_revision TEXT,
    target_revision TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX integrations_by_workspace ON integrations(workspace_id, created_at);

  CREATE TABLE leases (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    owner_session_id TEXT NOT NULL,
    owner_pid INTEGER NOT NULL,
    owner_start_marker TEXT,
    generation INTEGER NOT NULL,
    acquired_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL
  );

  -- Fencing generations survive a release, so a generation number is never reused.
  CREATE TABLE lease_fences (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL
  );

  CREATE TABLE journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    operation TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT 'null',
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX journal_by_scope_state ON journal(scope, state);
  `,
  `
  ALTER TABLE delegations ADD COLUMN launching_session_id TEXT;
  `,
  `
  ALTER TABLE workspaces ADD COLUMN closed INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE delegations ADD COLUMN task_label TEXT;
  `,
  `
  CREATE TABLE session_odds (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    odd_path TEXT NOT NULL,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, workspace_id, odd_path)
  );
  CREATE INDEX session_odds_by_workspace ON session_odds(workspace_id, last_at);
  CREATE INDEX session_odds_by_session ON session_odds(session_id, last_at);
  `,
  `
  CREATE TABLE primary_claims (
    repository_id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    owner_pid INTEGER NOT NULL,
    owner_start_marker TEXT,
    branch TEXT,
    generation INTEGER NOT NULL,
    acquired_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
];

/** How many times a migration attempt may lose the write lock before it gives up. */
const BUSY_ATTEMPTS = 10;

/** Backoff between attempts to take the migration write lock, bounded so a caller cannot stall. */
const BUSY_BACKOFF_MS = 5;
const BUSY_MAX_BACKOFF_MS = 100;

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/** CURRENT version recorded in the database file (0 for a new file). */
export function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

function assertSupported(version: number): void {
  if (version > MIGRATIONS.length) {
    throw new Error(
      `registry schema version ${version} is newer than this build supports (${MIGRATIONS.length})`,
    );
  }
}

function isBusyError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown }).errcode;
  if (errcode === SQLITE_BUSY || errcode === SQLITE_LOCKED) return true;
  return /database (table )?is locked/i.test(String((error as Error | undefined)?.message ?? ""));
}

/**
 * Apply every pending migration in one transaction, re-checking the version inside it.
 *
 * Another process may migrate between the check outside the transaction and acquiring the write
 * lock; re-reading `user_version` after `BEGIN IMMEDIATE` turns that loser into a no-op instead of
 * replaying DDL that is already applied.
 */
function migrateOnce(db: DatabaseSync): number {
  const before = readSchemaVersion(db);
  assertSupported(before);
  if (before === MIGRATIONS.length) return before;

  let version = before;
  withTransaction(db, () => {
    version = readSchemaVersion(db);
    assertSupported(version);
    while (version < MIGRATIONS.length) {
      const next = version + 1;
      const sql = MIGRATIONS[version];
      if (sql === undefined) throw new Error(`missing migration for version ${next}`);
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${next}`);
      version = next;
    }
  });
  return version;
}

/** Apply pending migrations and return the resulting schema version. */
export function migrate(db: DatabaseSync): number {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return migrateOnce(db);
    } catch (error) {
      // A concurrent migration holds the write lock: back off and re-check, never fail the open.
      if (!isBusyError(error) || attempt >= BUSY_ATTEMPTS) throw error;
      sleepSync(Math.min(BUSY_BACKOFF_MS * 2 ** attempt, BUSY_MAX_BACKOFF_MS));
    }
  }
}
