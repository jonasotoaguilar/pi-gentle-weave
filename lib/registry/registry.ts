import type { SQLInputValue, SQLOutputValue } from "node:sqlite";
import { newId } from "../ids.ts";
import type {
  AgentRole,
  Clock,
  CreationState,
  DelegationId,
  DelegationRecord,
  IntegrationId,
  IntegrationStatus,
  JournalEntry,
  Lifecycle,
  OddRef,
  Provenance,
  RepositoryId,
  RepositoryRecord,
  SessionAssociation,
  SessionId,
  SessionIdentityOutcome,
  SessionRecord,
  SnapshotId,
  SnapshotRecord,
  WorkspaceId,
  WorkspaceKind,
  WorkspaceRecord,
} from "../types.ts";
import { systemClock } from "../types.ts";
import { openDatabase, withTransaction } from "./db.ts";
import { migrate } from "./schema.ts";

/** Integration attempt recorded against a workspace. */
export interface IntegrationRecord {
  id: IntegrationId;
  workspaceId: WorkspaceId;
  delegationId: DelegationId | null;
  status: IntegrationStatus;
  sourceRevision: string | null;
  targetRevision: string | null;
  createdAt: number;
  updatedAt: number;
}

export type NamingSource = WorkspaceRecord["namingSource"];
export type JournalState = JournalEntry["state"];
export type ExecutionStatus = DelegationRecord["executionStatus"];

export interface RepositoryInput {
  commonDir: string;
  primaryPath: string;
}

export interface CreateWorkspaceIntent {
  /** Caller-supplied id, so the intent can be recorded before the Git worktree exists. */
  id?: WorkspaceId;
  repositoryId: RepositoryId;
  kind: WorkspaceKind;
  provenance: Provenance;
  displayName: string;
  namingSource?: NamingSource;
  path: string;
  branch?: string | null;
  baseRevision?: string | null;
  parentWorkspaceId?: WorkspaceId | null;
  lifecycle?: Lifecycle;
  closed?: boolean;
}

export interface MarkCreatedPatch {
  gitAdminDir?: string | null;
  branch?: string | null;
  baseRevision?: string | null;
  lifecycle?: Lifecycle;
  closed?: boolean;
}

export interface WorkspaceFilter {
  repositoryId?: RepositoryId;
  kind?: WorkspaceKind;
  lifecycle?: Lifecycle | readonly Lifecycle[];
  provenance?: Provenance;
  creationState?: CreationState;
  parentWorkspaceId?: WorkspaceId;
  activeOdd?: string;
  closed?: boolean;
}

export interface OddPatch {
  primaryOdd?: OddRef | null;
  associatedOdds?: readonly OddRef[];
  activeOdd?: string | null;
}

export interface SessionInput {
  id: SessionId;
  repositoryId: RepositoryId;
  file?: string | null;
  name?: string | null;
  identity?: SessionIdentityOutcome;
  meaningful?: boolean;
  createdAt?: number;
  /** Real activity time (Pi entry timestamp); defaults to the upsert time when omitted. */
  lastActivityAt?: number;
}

export interface SessionFilter {
  repositoryId?: RepositoryId;
}

export interface IdentityTransition {
  outcome: SessionIdentityOutcome;
  name?: string | null;
}

export interface IdentityIntent {
  journalId: number;
  session: SessionRecord;
}

export interface AssociationInput {
  sessionId: SessionId;
  workspaceId: WorkspaceId;
  cwd: string;
  associatedAt?: number;
}

export interface SessionOddInput {
  sessionId: SessionId;
  workspaceId: WorkspaceId;
  /** Canonical repository-relative ODD path, e.g. "odd/tasks/feature.md". */
  oddPath: string;
  /** Touch time; defaults to now. A repeat touch keeps first_at and advances last_at. */
  at?: number;
}

/** One session's touch of one ODD document inside one workspace. */
export interface SessionOddAssociation {
  sessionId: SessionId;
  workspaceId: WorkspaceId;
  oddPath: string;
  firstAt: number;
  lastAt: number;
}

export interface DelegationInput {
  id?: DelegationId;
  attemptId?: string;
  taskId?: string | null;
  role: AgentRole;
  parentWorkspaceId: WorkspaceId;
  childWorkspaceId?: WorkspaceId | null;
  baseSnapshotId?: SnapshotId | null;
  executionStatus?: ExecutionStatus;
  integrationStatus?: IntegrationStatus;
  /** Pi session that launched the delegation; primary-session reconciliation is tied to it. */
  launchingSessionId?: string | null;
  /** Short label of the assigned task/prompt, used to name retained candidates. */
  taskLabel?: string | null;
}

/** A delegation row including the launching session recorded by the registry migration. */
export interface RegistryDelegationRecord extends DelegationRecord {
  launchingSessionId: string | null;
  taskLabel: string | null;
}

export interface DelegationFilter {
  parentWorkspaceId?: WorkspaceId;
  childWorkspaceId?: WorkspaceId;
}

export interface SnapshotInput {
  id?: SnapshotId;
  workspaceId: WorkspaceId;
  treeHash: string;
  commitHash: string;
  headRevision?: string | null;
}

export interface IntegrationInput {
  id?: IntegrationId;
  workspaceId: WorkspaceId;
  delegationId?: DelegationId | null;
  status: IntegrationStatus;
  sourceRevision?: string | null;
  targetRevision?: string | null;
}

export interface JournalFilter {
  scope?: string;
  operation?: string;
  state?: JournalState;
}

/** Durable state of the whole product: repositories, workspaces, sessions and recovery records. */
export interface Registry {
  readonly dbPath: string;
  readonly schemaVersion: number;
  close(): void;
  repositories: {
    upsert(input: RepositoryInput): RepositoryRecord;
    get(id: RepositoryId): RepositoryRecord | null;
    getByCommonDir(commonDir: string): RepositoryRecord | null;
    list(): RepositoryRecord[];
  };
  workspaces: {
    createIntent(input: CreateWorkspaceIntent): WorkspaceRecord;
    markCreated(id: WorkspaceId, patch?: MarkCreatedPatch): WorkspaceRecord;
    markFailed(id: WorkspaceId): WorkspaceRecord;
    get(id: WorkspaceId): WorkspaceRecord | null;
    list(filter?: WorkspaceFilter): WorkspaceRecord[];
    /** Workspaces whose creation was announced but never confirmed. */
    listIncomplete(filter?: { repositoryId?: RepositoryId }): WorkspaceRecord[];
    setLifecycle(id: WorkspaceId, lifecycle: Lifecycle): WorkspaceRecord;
    setClosed(id: WorkspaceId, closed: boolean): WorkspaceRecord;
    rename(id: WorkspaceId, displayName: string, namingSource?: NamingSource): WorkspaceRecord;
    updatePath(
      id: WorkspaceId,
      path: string,
      options?: { branch?: string | null },
    ): WorkspaceRecord;
    setPendingMove(
      id: WorkspaceId,
      move: { toPath: string; toBranch: string | null } | null,
    ): WorkspaceRecord;
    setOdd(id: WorkspaceId, patch: OddPatch): WorkspaceRecord;
    setRecoveryRevision(id: WorkspaceId, revision: string | null): WorkspaceRecord;
    touch(id: WorkspaceId, at?: number): WorkspaceRecord;
  };
  sessions: {
    upsert(input: SessionInput): SessionRecord;
    get(id: SessionId): SessionRecord | null;
    list(filter?: SessionFilter): SessionRecord[];
    /**
     * Conditional identity update keyed by session id: applies only when the stored outcome still
     * equals `expected`, and never replaces a name that is already set.
     */
    compareAndSetIdentity(
      id: SessionId,
      expected: SessionIdentityOutcome,
      next: IdentityTransition,
    ): SessionRecord | null;
    /**
     * Remove the records of the given session ids, and their association history with them.
     * Used only to compensate a failed non-destructive import; returns the ids actually removed.
     */
    removeMany(ids: readonly SessionId[]): SessionId[];
    /** Persist the intended title and open the journal entry before mutating identity. */
    beginIdentityIntent(id: SessionId, intendedTitle: string): IdentityIntent;
    /** Finish an identity intent idempotently; a non-pending session is left alone. */
    completeIdentityIntent(
      id: SessionId,
      journalId: number,
      next: IdentityTransition,
    ): SessionRecord | null;
  };
  associations: {
    append(input: AssociationInput): SessionAssociation;
    listForSession(sessionId: SessionId): SessionAssociation[];
    listForWorkspace(workspaceId: WorkspaceId): SessionAssociation[];
    currentWorkspaceForSession(sessionId: SessionId): WorkspaceId | null;
    /**
     * Drop every association pointing at a workspace, used when that worktree goes away. A session
     * left with no association at all belongs to the project's primary checkout again.
     */
    removeForWorkspace(workspaceId: WorkspaceId): number;
  };
  sessionOdds: {
    /** Record (or refresh) one session's touch of one ODD in one workspace. */
    record(input: SessionOddInput): SessionOddAssociation;
    listForSession(sessionId: SessionId): SessionOddAssociation[];
    listForWorkspace(workspaceId: WorkspaceId): SessionOddAssociation[];
  };
  delegations: {
    create(input: DelegationInput): RegistryDelegationRecord;
    get(id: DelegationId): RegistryDelegationRecord | null;
    getByTaskId(taskId: string): RegistryDelegationRecord | null;
    list(filter?: DelegationFilter): RegistryDelegationRecord[];
    attachChild(id: DelegationId, childWorkspaceId: WorkspaceId): RegistryDelegationRecord;
    attachTask(id: DelegationId, taskId: string): RegistryDelegationRecord;
    setExecutionStatus(id: DelegationId, status: ExecutionStatus): RegistryDelegationRecord;
    setIntegrationStatus(id: DelegationId, status: IntegrationStatus): RegistryDelegationRecord;
  };
  snapshots: {
    create(input: SnapshotInput): SnapshotRecord;
    get(id: SnapshotId): SnapshotRecord | null;
    listForWorkspace(workspaceId: WorkspaceId): SnapshotRecord[];
    latestForWorkspace(workspaceId: WorkspaceId): SnapshotRecord | null;
  };
  integrations: {
    create(input: IntegrationInput): IntegrationRecord;
    get(id: IntegrationId): IntegrationRecord | null;
    listForWorkspace(workspaceId: WorkspaceId): IntegrationRecord[];
    /** Retained results in this repository still waiting for the parent's decision, oldest first. */
    listUndecided(repositoryId: RepositoryId): IntegrationRecord[];
    setStatus(id: IntegrationId, status: IntegrationStatus): IntegrationRecord;
  };
  journal: {
    start(scope: string, operation: string, payload?: unknown): number;
    complete(id: number, payload?: unknown): JournalEntry | null;
    fail(id: number, payload?: unknown): JournalEntry | null;
    rollBack(id: number, payload?: unknown): JournalEntry | null;
    get(id: number): JournalEntry | null;
    list(filter?: JournalFilter): JournalEntry[];
    /** Started operations that were never finished: the crash-recovery work list. */
    listIncomplete(scope?: string): JournalEntry[];
  };
}

export interface RegistryOptions {
  clock?: Clock;
}

type Row = Record<string, SQLOutputValue>;

function text(value: SQLOutputValue | undefined): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function nullableText(value: SQLOutputValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function integer(value: SQLOutputValue | undefined): number {
  return Number(value ?? 0);
}

function flag(value: SQLOutputValue | undefined): boolean {
  return Number(value ?? 0) !== 0;
}

function parseJson<T>(value: SQLOutputValue | undefined, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function encode(value: unknown): string {
  return JSON.stringify(value ?? null);
}

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

function mapRepository(row: Row): RepositoryRecord {
  return {
    id: text(row.id),
    commonDir: text(row.common_dir),
    primaryPath: text(row.primary_path),
    createdAt: integer(row.created_at),
  };
}

function mapWorkspace(row: Row): WorkspaceRecord {
  return {
    id: text(row.id),
    repositoryId: text(row.repository_id),
    kind: text(row.kind) as WorkspaceKind,
    provenance: text(row.provenance) as Provenance,
    lifecycle: text(row.lifecycle) as Lifecycle,
    closed: flag(row.closed),
    creationState: text(row.creation_state) as CreationState,
    displayName: text(row.display_name),
    namingSource: text(row.naming_source) as NamingSource,
    path: text(row.path),
    previousPaths: parseJson<string[]>(row.previous_paths, []),
    branch: nullableText(row.branch),
    baseRevision: nullableText(row.base_revision),
    recoveryRevision: nullableText(row.recovery_revision),
    gitAdminDir: nullableText(row.git_admin_dir),
    primaryOdd: parseJson<OddRef | null>(row.primary_odd, null),
    associatedOdds: parseJson<OddRef[]>(row.associated_odds, []),
    activeOdd: nullableText(row.active_odd),
    parentWorkspaceId: nullableText(row.parent_workspace_id),
    pendingMove: parseJson<{ toPath: string; toBranch: string | null } | null>(
      row.pending_move,
      null,
    ),
    createdAt: integer(row.created_at),
    updatedAt: integer(row.updated_at),
    lastActivityAt: integer(row.last_activity_at),
  };
}

function mapSession(row: Row): SessionRecord {
  return {
    id: text(row.id),
    repositoryId: text(row.repository_id),
    file: nullableText(row.file),
    name: nullableText(row.name),
    identity: text(row.identity) as SessionIdentityOutcome,
    intendedTitle: nullableText(row.intended_title),
    meaningful: flag(row.meaningful),
    createdAt: integer(row.created_at),
    lastActivityAt: integer(row.last_activity_at),
  };
}

function mapAssociation(row: Row): SessionAssociation {
  return {
    sessionId: text(row.session_id),
    workspaceId: text(row.workspace_id),
    cwd: text(row.cwd),
    associatedAt: integer(row.associated_at),
  };
}

function mapSessionOdd(row: Row): SessionOddAssociation {
  return {
    sessionId: text(row.session_id),
    workspaceId: text(row.workspace_id),
    oddPath: text(row.odd_path),
    firstAt: integer(row.first_at),
    lastAt: integer(row.last_at),
  };
}

function mapDelegation(row: Row): RegistryDelegationRecord {
  return {
    id: text(row.id),
    attemptId: text(row.attempt_id),
    taskId: nullableText(row.task_id),
    role: text(row.role) as AgentRole,
    parentWorkspaceId: text(row.parent_workspace_id),
    childWorkspaceId: nullableText(row.child_workspace_id),
    baseSnapshotId: nullableText(row.base_snapshot_id),
    executionStatus: text(row.execution_status) as ExecutionStatus,
    integrationStatus: text(row.integration_status) as IntegrationStatus,
    launchingSessionId: nullableText(row.launching_session_id),
    taskLabel: nullableText(row.task_label),
    createdAt: integer(row.created_at),
    updatedAt: integer(row.updated_at),
  };
}

function mapSnapshot(row: Row): SnapshotRecord {
  return {
    id: text(row.id),
    workspaceId: text(row.workspace_id),
    treeHash: text(row.tree_hash),
    commitHash: text(row.commit_hash),
    headRevision: nullableText(row.head_revision),
    createdAt: integer(row.created_at),
  };
}

function mapIntegration(row: Row): IntegrationRecord {
  return {
    id: text(row.id),
    workspaceId: text(row.workspace_id),
    delegationId: nullableText(row.delegation_id),
    status: text(row.status) as IntegrationStatus,
    sourceRevision: nullableText(row.source_revision),
    targetRevision: nullableText(row.target_revision),
    createdAt: integer(row.created_at),
    updatedAt: integer(row.updated_at),
  };
}

function mapJournal(row: Row): JournalEntry {
  return {
    id: integer(row.id),
    scope: text(row.scope),
    operation: text(row.operation),
    payload: parseJson<unknown>(row.payload, null),
    state: text(row.state) as JournalState,
    createdAt: integer(row.created_at),
    updatedAt: integer(row.updated_at),
  };
}

/**
 * Identity outcomes that are already written and therefore never change again.
 *
 * `pending` and `unavailable` may still transition; `assigned` and `preserved` are the result of
 * the one-time check and are immutable.
 */
function isFinalIdentity(identity: SessionIdentityOutcome): boolean {
  return identity === "assigned" || identity === "preserved";
}

/** Whether a started journal entry is the identity intent for this session and title. */
function isIdentityIntent(entry: JournalEntry, id: SessionId, intendedTitle: string): boolean {
  if (entry.operation !== "session_identity") return false;
  const payload = entry.payload as { sessionId?: unknown; intendedTitle?: unknown } | null;
  return payload?.sessionId === id && payload.intendedTitle === intendedTitle;
}

/** Columns of `workspaces` in insert order. */
const WORKSPACE_COLUMNS = [
  "id",
  "repository_id",
  "kind",
  "provenance",
  "lifecycle",
  "closed",
  "creation_state",
  "display_name",
  "naming_source",
  "path",
  "previous_paths",
  "branch",
  "base_revision",
  "recovery_revision",
  "git_admin_dir",
  "primary_odd",
  "associated_odds",
  "active_odd",
  "parent_workspace_id",
  "pending_move",
  "created_at",
  "updated_at",
  "last_activity_at",
] as const;

/**
 * Open (creating and migrating if needed) the durable registry.
 *
 * Every method is synchronous and transactional: a caller either sees the previous state or the
 * complete new one, including when another process writes at the same time.
 */
export function openRegistry(dbPath: string, options: RegistryOptions = {}): Registry {
  const db = openDatabase(dbPath);
  const schemaVersion = migrate(db);
  const clock = options.clock ?? systemClock;
  const now = (): number => clock.now();

  function query<T>(sql: string, params: SQLInputValue[], map: (row: Row) => T): T | null {
    const row = db.prepare(sql).get(...params) as Row | undefined;
    return row === undefined ? null : map(row);
  }

  function queryAll<T>(sql: string, params: SQLInputValue[], map: (row: Row) => T): T[] {
    return (db.prepare(sql).all(...params) as Row[]).map(map);
  }

  function workspaceRow(id: WorkspaceId): WorkspaceRecord | null {
    return query("SELECT * FROM workspaces WHERE id = ?", [id], mapWorkspace);
  }

  function requireWorkspace(id: WorkspaceId): WorkspaceRecord {
    const workspace = workspaceRow(id);
    if (workspace === null) throw new Error(`workspace not found: ${id}`);
    return workspace;
  }

  function sessionRow(id: SessionId): SessionRecord | null {
    return query("SELECT * FROM sessions WHERE id = ?", [id], mapSession);
  }

  function requireSession(id: SessionId): SessionRecord {
    const session = sessionRow(id);
    if (session === null) throw new Error(`session not found: ${id}`);
    return session;
  }

  function delegationRow(id: DelegationId): RegistryDelegationRecord | null {
    return query("SELECT * FROM delegations WHERE id = ?", [id], mapDelegation);
  }

  function requireDelegation(id: DelegationId): RegistryDelegationRecord {
    const delegation = delegationRow(id);
    if (delegation === null) throw new Error(`delegation not found: ${id}`);
    return delegation;
  }

  function integrationRow(id: IntegrationId): IntegrationRecord | null {
    return query("SELECT * FROM integrations WHERE id = ?", [id], mapIntegration);
  }

  function requireIntegration(id: IntegrationId): IntegrationRecord {
    const integration = integrationRow(id);
    if (integration === null) throw new Error(`integration not found: ${id}`);
    return integration;
  }

  function journalRow(id: number): JournalEntry | null {
    return query("SELECT * FROM journal WHERE id = ?", [id], mapJournal);
  }

  function updateWorkspace(
    id: WorkspaceId,
    fields: Record<string, SQLInputValue>,
  ): WorkspaceRecord {
    return withTransaction(db, () => {
      const entries = Object.entries(fields);
      if (entries.length > 0) {
        const assignments = entries.map(([column]) => `${column} = ?`).join(", ");
        db.prepare(`UPDATE workspaces SET ${assignments}, updated_at = ? WHERE id = ?`).run(
          ...entries.map(([, value]) => value),
          now(),
          id,
        );
      }
      return requireWorkspace(id);
    });
  }

  const repositories: Registry["repositories"] = {
    upsert(input) {
      return withTransaction(db, () => {
        const at = now();
        const existing = repositories.getByCommonDir(input.commonDir);
        if (existing === null) {
          db.prepare(
            "INSERT INTO repositories (id, common_dir, primary_path, created_at) VALUES (?, ?, ?, ?)",
          ).run(newId(), input.commonDir, input.primaryPath, at);
        } else {
          db.prepare("UPDATE repositories SET primary_path = ? WHERE id = ?").run(
            input.primaryPath,
            existing.id,
          );
        }
        const stored = repositories.getByCommonDir(input.commonDir);
        if (stored === null) throw new Error(`repository not stored: ${input.commonDir}`);
        return stored;
      });
    },
    get(id) {
      return query("SELECT * FROM repositories WHERE id = ?", [id], mapRepository);
    },
    getByCommonDir(commonDir) {
      return query("SELECT * FROM repositories WHERE common_dir = ?", [commonDir], mapRepository);
    },
    list() {
      return queryAll(
        "SELECT * FROM repositories ORDER BY created_at ASC, id ASC",
        [],
        mapRepository,
      );
    },
  };

  function buildWorkspaceFilter(filter: WorkspaceFilter): {
    where: string;
    params: SQLInputValue[];
  } {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.repositoryId !== undefined) {
      clauses.push("repository_id = ?");
      params.push(filter.repositoryId);
    }
    if (filter.kind !== undefined) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.provenance !== undefined) {
      clauses.push("provenance = ?");
      params.push(filter.provenance);
    }
    if (filter.creationState !== undefined) {
      clauses.push("creation_state = ?");
      params.push(filter.creationState);
    }
    if (filter.parentWorkspaceId !== undefined) {
      clauses.push("parent_workspace_id = ?");
      params.push(filter.parentWorkspaceId);
    }
    if (filter.activeOdd !== undefined) {
      clauses.push("active_odd = ?");
      params.push(filter.activeOdd);
    }
    if (filter.lifecycle !== undefined) {
      const values = Array.isArray(filter.lifecycle) ? filter.lifecycle : [filter.lifecycle];
      if (values.length === 0) {
        clauses.push("0 = 1");
      } else {
        clauses.push(`lifecycle IN (${placeholders(values.length)})`);
        params.push(...values);
      }
    }
    if (filter.closed !== undefined) {
      clauses.push("closed = ?");
      params.push(filter.closed ? 1 : 0);
    }
    return { where: clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`, params };
  }

  const workspaces: Registry["workspaces"] = {
    createIntent(input) {
      const at = now();
      const id = input.id ?? newId();
      return withTransaction(db, () => {
        db.prepare(
          `INSERT INTO workspaces (${WORKSPACE_COLUMNS.join(", ")})
           VALUES (${placeholders(WORKSPACE_COLUMNS.length)})`,
        ).run(
          id,
          input.repositoryId,
          input.kind,
          input.provenance,
          input.lifecycle ?? "active",
          input.closed === true ? 1 : 0,
          "intent",
          input.displayName,
          input.namingSource ?? "manual",
          input.path,
          encode([]),
          input.branch ?? null,
          input.baseRevision ?? null,
          null,
          null,
          encode(null),
          encode([]),
          null,
          input.parentWorkspaceId ?? null,
          encode(null),
          at,
          at,
          at,
        );
        return requireWorkspace(id);
      });
    },
    markCreated(id, patch = {}) {
      const fields: Record<string, SQLInputValue> = {
        creation_state: "created",
        lifecycle: patch.lifecycle ?? "active",
      };
      if (patch.gitAdminDir !== undefined) fields.git_admin_dir = patch.gitAdminDir;
      if (patch.branch !== undefined) fields.branch = patch.branch;
      if (patch.baseRevision !== undefined) fields.base_revision = patch.baseRevision;
      if (patch.closed !== undefined) fields.closed = patch.closed ? 1 : 0;
      return updateWorkspace(id, fields);
    },
    markFailed(id) {
      return updateWorkspace(id, { creation_state: "failed" });
    },
    get(id) {
      return workspaceRow(id);
    },
    list(filter = {}) {
      const { where, params } = buildWorkspaceFilter(filter);
      return queryAll(
        `SELECT * FROM workspaces${where} ORDER BY created_at ASC, id ASC`,
        params,
        mapWorkspace,
      );
    },
    listIncomplete(filter = {}) {
      return workspaces.list({ creationState: "intent", ...filter });
    },
    setLifecycle(id, lifecycle) {
      return updateWorkspace(id, { lifecycle });
    },
    setClosed(id, closed) {
      return updateWorkspace(id, { closed: closed ? 1 : 0 });
    },
    rename(id, displayName, namingSource = "manual") {
      return updateWorkspace(id, { display_name: displayName, naming_source: namingSource });
    },
    updatePath(id, path, options = {}) {
      return withTransaction(db, () => {
        const current = requireWorkspace(id);
        const fields: Record<string, SQLInputValue> = {
          path,
          previous_paths:
            current.path === path
              ? encode(current.previousPaths)
              : encode([...current.previousPaths, current.path]),
        };
        if (options.branch !== undefined) fields.branch = options.branch;
        return updateWorkspace(id, fields);
      });
    },
    setPendingMove(id, move) {
      return updateWorkspace(id, { pending_move: encode(move) });
    },
    setOdd(id, patch) {
      const fields: Record<string, SQLInputValue> = {};
      if (patch.primaryOdd !== undefined) fields.primary_odd = encode(patch.primaryOdd);
      if (patch.associatedOdds !== undefined) fields.associated_odds = encode(patch.associatedOdds);
      if (patch.activeOdd !== undefined) fields.active_odd = patch.activeOdd;
      return updateWorkspace(id, fields);
    },
    setRecoveryRevision(id, revision) {
      return updateWorkspace(id, { recovery_revision: revision });
    },
    touch(id, at) {
      return updateWorkspace(id, { last_activity_at: at ?? now() });
    },
  };

  const sessions: Registry["sessions"] = {
    upsert(input) {
      const at = now();
      const lastActivityAt = input.lastActivityAt ?? at;
      return withTransaction(db, () => {
        const existing = sessionRow(input.id);
        if (existing === null) {
          db.prepare(
            `INSERT INTO sessions (id, repository_id, file, name, identity, intended_title,
               meaningful, created_at, last_activity_at)
             VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          ).run(
            input.id,
            input.repositoryId,
            input.file ?? null,
            input.name ?? null,
            input.identity ?? "pending",
            input.meaningful === true ? 1 : 0,
            input.createdAt ?? at,
            lastActivityAt,
          );
        } else {
          // Identity is owned by the compare-and-set path, and an existing name is never replaced:
          // only a missing name or a new "meaningful" fact is filled in.
          db.prepare(
            `UPDATE sessions SET repository_id = ?, file = COALESCE(?, file),
               name = COALESCE(name, ?), meaningful = MAX(meaningful, ?), last_activity_at = ?
             WHERE id = ?`,
          ).run(
            input.repositoryId,
            input.file ?? null,
            input.name ?? null,
            input.meaningful === true ? 1 : 0,
            lastActivityAt,
            input.id,
          );
        }
        return requireSession(input.id);
      });
    },
    get(id) {
      return sessionRow(id);
    },
    list(filter = {}) {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter.repositoryId !== undefined) {
        clauses.push("repository_id = ?");
        params.push(filter.repositoryId);
      }
      const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
      return queryAll(
        `SELECT * FROM sessions${where} ORDER BY created_at ASC, id ASC`,
        params,
        mapSession,
      );
    },
    removeMany(ids) {
      if (ids.length === 0) return [];
      return withTransaction(db, () => {
        const placeholders = ids.map(() => "?").join(", ");
        const removed = queryAll(
          `SELECT id FROM sessions WHERE id IN (${placeholders})`,
          [...ids],
          (row) => String(row.id),
        );
        if (removed.length === 0) return [];
        // Associations follow their session so no association outlives its record.
        db.prepare(`DELETE FROM session_workspaces WHERE session_id IN (${placeholders})`).run(
          ...ids,
        );
        db.prepare(`DELETE FROM session_odds WHERE session_id IN (${placeholders})`).run(...ids);
        db.prepare(`DELETE FROM sessions WHERE id IN (${placeholders})`).run(...ids);
        return removed;
      });
    },
    compareAndSetIdentity(id, expected, next) {
      return withTransaction(db, () => {
        const current = sessionRow(id);
        if (current === null) return null;
        if (current.identity !== expected) return null;
        // The one-time fallback runs once per session: an identity that is already written is
        // final, so a later call can never erase or replace it.
        if (isFinalIdentity(current.identity)) return null;
        const name = next.name === undefined ? current.name : next.name;
        if (current.name !== null && name !== null && name !== current.name) return null;
        db.prepare(
          "UPDATE sessions SET identity = ?, name = ?, last_activity_at = ? WHERE id = ?",
        ).run(next.outcome, name, now(), id);
        return requireSession(id);
      });
    },
    beginIdentityIntent(id, intendedTitle) {
      return withTransaction(db, () => {
        requireSession(id);
        // A retry of the same intent (crash before mutation) finishes the entry that was opened,
        // instead of journaling the naming decision twice.
        const pending = journal
          .listIncomplete(`session:${id}`)
          .find((entry) => isIdentityIntent(entry, id, intendedTitle));
        if (pending !== undefined) return { journalId: pending.id, session: requireSession(id) };
        db.prepare("UPDATE sessions SET intended_title = ? WHERE id = ?").run(intendedTitle, id);
        const journalId = journal.start(`session:${id}`, "session_identity", {
          sessionId: id,
          intendedTitle,
        });
        return { journalId, session: requireSession(id) };
      });
    },
    completeIdentityIntent(id, journalId, next) {
      return withTransaction(db, () => {
        const current = sessionRow(id);
        if (current === null) return null;
        // Only the entry opened for this session can be completed by it; a foreign journal id
        // stays started for the session that owns it.
        const entry = journalRow(journalId);
        if (entry === null || entry.scope !== `session:${id}`) return null;
        if (current.identity !== "pending") return null;
        const name = next.name === undefined ? current.name : next.name;
        if (current.name !== null && name !== null && name !== current.name) return null;
        db.prepare(
          "UPDATE sessions SET identity = ?, name = ?, intended_title = NULL, last_activity_at = ? WHERE id = ?",
        ).run(next.outcome, name, now(), id);
        journal.complete(journalId);
        return requireSession(id);
      });
    },
  };

  const associations: Registry["associations"] = {
    append(input) {
      return withTransaction(db, () => {
        const result = db
          .prepare(
            "INSERT INTO session_workspaces (session_id, workspace_id, cwd, associated_at) VALUES (?, ?, ?, ?)",
          )
          .run(input.sessionId, input.workspaceId, input.cwd, input.associatedAt ?? now());
        const row = db
          .prepare("SELECT * FROM session_workspaces WHERE id = ?")
          .get(Number(result.lastInsertRowid)) as Row | undefined;
        if (row === undefined) throw new Error("association was not stored");
        return mapAssociation(row);
      });
    },
    listForSession(sessionId) {
      return queryAll(
        "SELECT * FROM session_workspaces WHERE session_id = ? ORDER BY associated_at ASC, id ASC",
        [sessionId],
        mapAssociation,
      );
    },
    listForWorkspace(workspaceId) {
      return queryAll(
        "SELECT * FROM session_workspaces WHERE workspace_id = ? ORDER BY associated_at ASC, id ASC",
        [workspaceId],
        mapAssociation,
      );
    },
    removeForWorkspace(workspaceId) {
      return withTransaction(db, () => {
        const result = db
          .prepare("DELETE FROM session_workspaces WHERE workspace_id = ?")
          .run(workspaceId);
        return Number(result.changes);
      });
    },
    currentWorkspaceForSession(sessionId) {
      const row = query(
        "SELECT * FROM session_workspaces WHERE session_id = ? ORDER BY associated_at DESC, id DESC LIMIT 1",
        [sessionId],
        mapAssociation,
      );
      return row === null ? null : row.workspaceId;
    },
  };

  const sessionOdds: Registry["sessionOdds"] = {
    record(input) {
      const at = input.at ?? now();
      return withTransaction(db, () => {
        db.prepare(
          `INSERT INTO session_odds (session_id, workspace_id, odd_path, first_at, last_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (session_id, workspace_id, odd_path)
           DO UPDATE SET last_at = MAX(last_at, excluded.last_at)`,
        ).run(input.sessionId, input.workspaceId, input.oddPath, at, at);
        const row = query(
          "SELECT * FROM session_odds WHERE session_id = ? AND workspace_id = ? AND odd_path = ?",
          [input.sessionId, input.workspaceId, input.oddPath],
          mapSessionOdd,
        );
        if (row === null) throw new Error("session ODD touch was not stored");
        return row;
      });
    },
    listForSession(sessionId) {
      return queryAll(
        "SELECT * FROM session_odds WHERE session_id = ? ORDER BY first_at ASC, last_at ASC, rowid ASC",
        [sessionId],
        mapSessionOdd,
      );
    },
    listForWorkspace(workspaceId) {
      return queryAll(
        "SELECT * FROM session_odds WHERE workspace_id = ? ORDER BY first_at ASC, last_at ASC, rowid ASC",
        [workspaceId],
        mapSessionOdd,
      );
    },
  };

  const delegations: Registry["delegations"] = {
    create(input) {
      const at = now();
      const id = input.id ?? newId();
      return withTransaction(db, () => {
        db.prepare(
          `INSERT INTO delegations (id, attempt_id, task_id, role, parent_workspace_id,
             child_workspace_id, base_snapshot_id, execution_status, integration_status,
             launching_session_id, task_label, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.attemptId ?? newId(),
          input.taskId ?? null,
          input.role,
          input.parentWorkspaceId,
          input.childWorkspaceId ?? null,
          input.baseSnapshotId ?? null,
          input.executionStatus ?? "queued",
          input.integrationStatus ?? "not_applicable",
          input.launchingSessionId ?? null,
          input.taskLabel ?? null,
          at,
          at,
        );
        return requireDelegation(id);
      });
    },
    get(id) {
      return delegationRow(id);
    },
    getByTaskId(taskId) {
      return query("SELECT * FROM delegations WHERE task_id = ?", [taskId], mapDelegation);
    },
    list(filter = {}) {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter.parentWorkspaceId !== undefined) {
        clauses.push("parent_workspace_id = ?");
        params.push(filter.parentWorkspaceId);
      }
      if (filter.childWorkspaceId !== undefined) {
        clauses.push("child_workspace_id = ?");
        params.push(filter.childWorkspaceId);
      }
      const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
      return queryAll(
        `SELECT * FROM delegations${where} ORDER BY created_at ASC, id ASC`,
        params,
        mapDelegation,
      );
    },
    attachTask(id, taskId) {
      return withTransaction(db, () => {
        db.prepare("UPDATE delegations SET task_id = ?, updated_at = ? WHERE id = ?").run(
          taskId,
          now(),
          id,
        );
        return requireDelegation(id);
      });
    },
    attachChild(id, childWorkspaceId) {
      return withTransaction(db, () => {
        db.prepare(
          "UPDATE delegations SET child_workspace_id = ?, updated_at = ? WHERE id = ?",
        ).run(childWorkspaceId, now(), id);
        return requireDelegation(id);
      });
    },
    setExecutionStatus(id, status) {
      return withTransaction(db, () => {
        db.prepare("UPDATE delegations SET execution_status = ?, updated_at = ? WHERE id = ?").run(
          status,
          now(),
          id,
        );
        return requireDelegation(id);
      });
    },
    setIntegrationStatus(id, status) {
      return withTransaction(db, () => {
        db.prepare(
          "UPDATE delegations SET integration_status = ?, updated_at = ? WHERE id = ?",
        ).run(status, now(), id);
        return requireDelegation(id);
      });
    },
  };

  const snapshots: Registry["snapshots"] = {
    create(input) {
      const id = input.id ?? newId();
      return withTransaction(db, () => {
        db.prepare(
          `INSERT INTO snapshots (id, workspace_id, tree_hash, commit_hash, head_revision, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.workspaceId,
          input.treeHash,
          input.commitHash,
          input.headRevision ?? null,
          now(),
        );
        const row = query("SELECT * FROM snapshots WHERE id = ?", [id], mapSnapshot);
        if (row === null) throw new Error(`snapshot not stored: ${id}`);
        return row;
      });
    },
    get(id) {
      return query("SELECT * FROM snapshots WHERE id = ?", [id], mapSnapshot);
    },
    listForWorkspace(workspaceId) {
      return queryAll(
        "SELECT * FROM snapshots WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC",
        [workspaceId],
        mapSnapshot,
      );
    },
    latestForWorkspace(workspaceId) {
      return query(
        "SELECT * FROM snapshots WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
        [workspaceId],
        mapSnapshot,
      );
    },
  };

  const integrations: Registry["integrations"] = {
    create(input) {
      const id = input.id ?? newId();
      const at = now();
      return withTransaction(db, () => {
        db.prepare(
          `INSERT INTO integrations (id, workspace_id, delegation_id, status, source_revision,
             target_revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.workspaceId,
          input.delegationId ?? null,
          input.status,
          input.sourceRevision ?? null,
          input.targetRevision ?? null,
          at,
          at,
        );
        return requireIntegration(id);
      });
    },
    get(id) {
      return integrationRow(id);
    },
    listForWorkspace(workspaceId) {
      return queryAll(
        "SELECT * FROM integrations WHERE workspace_id = ? ORDER BY created_at ASC, rowid ASC",
        [workspaceId],
        mapIntegration,
      );
    },
    listUndecided(repositoryId) {
      return queryAll(
        `SELECT i.* FROM integrations i
           JOIN workspaces w ON w.id = i.workspace_id
          WHERE w.repository_id = ? AND i.status IN ('pending', 'conflict', 'failed')
          ORDER BY i.created_at ASC, i.rowid ASC`,
        [repositoryId],
        mapIntegration,
      );
    },
    setStatus(id, status) {
      return withTransaction(db, () => {
        db.prepare("UPDATE integrations SET status = ?, updated_at = ? WHERE id = ?").run(
          status,
          now(),
          id,
        );
        return requireIntegration(id);
      });
    },
  };

  function writeJournalState(
    id: number,
    state: JournalState,
    payload?: unknown,
  ): JournalEntry | null {
    return withTransaction(db, () => {
      const existing = journalRow(id);
      if (existing === null) return null;
      db.prepare("UPDATE journal SET state = ?, payload = ?, updated_at = ? WHERE id = ?").run(
        state,
        encode(payload === undefined ? existing.payload : payload),
        now(),
        id,
      );
      return journalRow(id);
    });
  }

  const journal: Registry["journal"] = {
    start(scope, operation, payload) {
      return withTransaction(db, () => {
        const at = now();
        const result = db
          .prepare(
            "INSERT INTO journal (scope, operation, payload, state, created_at, updated_at) VALUES (?, ?, ?, 'started', ?, ?)",
          )
          .run(scope, operation, encode(payload), at, at);
        return Number(result.lastInsertRowid);
      });
    },
    complete(id, payload) {
      return writeJournalState(id, "completed", payload);
    },
    fail(id, payload) {
      return writeJournalState(id, "failed", payload);
    },
    rollBack(id, payload) {
      return writeJournalState(id, "rolled_back", payload);
    },
    get(id) {
      return journalRow(id);
    },
    list(filter = {}) {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter.scope !== undefined) {
        clauses.push("scope = ?");
        params.push(filter.scope);
      }
      if (filter.operation !== undefined) {
        clauses.push("operation = ?");
        params.push(filter.operation);
      }
      if (filter.state !== undefined) {
        clauses.push("state = ?");
        params.push(filter.state);
      }
      const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
      return queryAll(`SELECT * FROM journal${where} ORDER BY id ASC`, params, mapJournal);
    },
    listIncomplete(scope) {
      return scope === undefined
        ? journal.list({ state: "started" })
        : journal.list({ state: "started", scope });
    },
  };

  return {
    dbPath,
    schemaVersion,
    close: () => db.close(),
    repositories,
    workspaces,
    sessions,
    associations,
    sessionOdds,
    delegations,
    snapshots,
    integrations,
    journal,
  };
}
