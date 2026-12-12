import { defaultConfig } from "../../../src/core/config.ts";
import type {
  DiagnosticsAdapter,
  DiagnosticsDeps,
  DiagnosticsSession,
} from "../../../src/core/diagnostics/index.ts";
import type {
  DelegationRecord,
  JournalEntry,
  LeaseRecord,
  RepositoryRecord,
  WorkspaceRecord,
} from "../../../src/core/types.ts";

export function fixtureRepository(overrides: Partial<RepositoryRecord> = {}): RepositoryRecord {
  return {
    id: "repo-1",
    commonDir: "/fixtures/repo/.git",
    primaryPath: "/fixtures/repo",
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function fixtureWorkspace(overrides: Partial<WorkspaceRecord> = {}): WorkspaceRecord {
  return {
    id: "ws-1",
    repositoryId: "repo-1",
    kind: "root",
    provenance: "manual",
    lifecycle: "active",
    creationState: "created",
    displayName: "feature",
    namingSource: "manual",
    path: "/fixtures/feature",
    previousPaths: [],
    branch: "workspace/feature",
    baseRevision: "aaa111",
    recoveryRevision: null,
    gitAdminDir: "/fixtures/repo/.git/worktrees/feature",
    primaryOdd: null,
    associatedOdds: [],
    activeOdd: null,
    parentWorkspaceId: null,
    pendingMove: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function fixtureSession(overrides: Partial<DiagnosticsSession> = {}): DiagnosticsSession {
  return { id: "sess-1", cwd: "/fixtures/feature", workspaceId: "ws-1", ...overrides };
}

export function fixtureLease(overrides: Partial<LeaseRecord> = {}): LeaseRecord {
  return {
    workspaceId: "ws-1",
    ownerSessionId: "sess-1",
    ownerPid: 4242,
    ownerStartMarker: "12345",
    generation: 3,
    acquiredAt: 1_700_000_000_000,
    heartbeatAt: 1_700_000_000_500,
    ...overrides,
  };
}

export function fixtureDelegation(overrides: Partial<DelegationRecord> = {}): DelegationRecord {
  return {
    id: "deleg-1",
    attemptId: "attempt-1",
    taskId: "task-1",
    role: "worker",
    parentWorkspaceId: "ws-1",
    childWorkspaceId: "ws-child",
    baseSnapshotId: "snap-1",
    executionStatus: "succeeded",
    integrationStatus: "pending",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function fixtureJournalEntry(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    id: 1,
    scope: "reconcile",
    operation: "publish",
    payload: { parentWorkspaceId: "ws-1" },
    state: "started",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

export function fixtureAdapter(overrides: Partial<DiagnosticsAdapter> = {}): DiagnosticsAdapter {
  return { name: "gentle-shell", version: "5.3.0", discovery: null, ...overrides };
}

/** Complete dependency set for the collector; every slice is overridable per test. */
export function diagnosticsDeps(overrides: Partial<DiagnosticsDeps> = {}): DiagnosticsDeps {
  return {
    config: defaultConfig,
    adapter: fixtureAdapter(),
    repository: null,
    stateDir: "/tmp/pi-ws-state",
    registryPath: "/tmp/pi-ws-state/registry.db",
    session: null,
    workspaces: [],
    lease: null,
    delegations: [],
    journal: [],
    pathExists: () => true,
    ...overrides,
  };
}
