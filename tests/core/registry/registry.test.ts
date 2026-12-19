import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Registry } from "../../../lib/registry/index.ts";
import { openRegistry } from "../../../lib/registry/index.ts";
import type { Clock } from "../../../lib/types.ts";
import { must } from "./helpers.ts";

class TestClock implements Clock {
  private current = 1_000;

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

let dir: string;
let clock: TestClock;
let registry: Registry;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-ws-registry-"));
  clock = new TestClock();
  registry = openRegistry(join(dir, "registry.db"), { clock });
});

afterEach(async () => {
  registry.close();
  await rm(dir, { recursive: true, force: true });
});

function seedRepository(commonDir = join(dir, "repo.git"), primaryPath = join(dir, "repo")) {
  return registry.repositories.upsert({ commonDir, primaryPath });
}

function seedWorkspace(
  repositoryId: string,
  overrides: Partial<Parameters<Registry["workspaces"]["createIntent"]>[0]> = {},
) {
  const id = overrides.id ?? `ws-${Math.random().toString(16).slice(2, 10)}`;
  return registry.workspaces.createIntent({
    id,
    repositoryId,
    kind: "root",
    provenance: "automatic",
    displayName: `provisional-${id}`,
    path: join(dir, "worktrees", id),
    ...overrides,
  });
}

describe("repositories", () => {
  it("upserts by canonical common dir and keeps a stable id", () => {
    const first = seedRepository();
    clock.advance(50);
    const second = registry.repositories.upsert({
      commonDir: first.commonDir,
      primaryPath: join(dir, "moved-primary"),
    });

    expect(second.id).toBe(first.id);
    expect(second.primaryPath).toBe(join(dir, "moved-primary"));
    expect(second.createdAt).toBe(first.createdAt);
    expect(registry.repositories.list()).toHaveLength(1);
  });

  it("distinguishes unrelated common dirs and looks them up", () => {
    const first = seedRepository(join(dir, "a.git"), join(dir, "a"));
    const second = seedRepository(join(dir, "b.git"), join(dir, "b"));

    expect(first.id).not.toBe(second.id);
    expect(must(registry.repositories.get(first.id)).commonDir).toBe(join(dir, "a.git"));
    expect(must(registry.repositories.getByCommonDir(join(dir, "b.git"))).id).toBe(second.id);
    expect(registry.repositories.get("missing")).toBeNull();
    expect(registry.repositories.getByCommonDir(join(dir, "nope.git"))).toBeNull();
  });

  it("never groups clones that only share a remote", () => {
    const first = seedRepository(join(dir, "clone-1", ".git"), join(dir, "clone-1"));
    const second = seedRepository(join(dir, "clone-2", ".git"), join(dir, "clone-2"));
    expect(registry.repositories.list()).toHaveLength(2);
    expect(first.id).not.toBe(second.id);
  });
});

describe("workspace creation intent", () => {
  it("persists intent before any Git operation and exposes it as incomplete", () => {
    const repository = seedRepository();
    const workspace = seedWorkspace(repository.id, { id: "ws-intent" });

    expect(workspace.creationState).toBe("intent");
    expect(workspace.lifecycle).toBe("active");
    expect(workspace.namingSource).toBe("manual");
    expect(workspace.createdAt).toBe(clock.now());
    expect(workspace.updatedAt).toBe(clock.now());
    expect(workspace.lastActivityAt).toBe(clock.now());
    expect(workspace.previousPaths).toEqual([]);
    expect(registry.workspaces.listIncomplete().map((entry) => entry.id)).toEqual(["ws-intent"]);
  });

  it("marks a created workspace and drops it from the incomplete query", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-created" });

    clock.advance(10);
    const created = registry.workspaces.markCreated("ws-created", {
      gitAdminDir: join(dir, "repo.git", "worktrees", "ws-created"),
      branch: "workspace/a82f",
      baseRevision: "0123456",
    });

    expect(created.creationState).toBe("created");
    expect(created.lifecycle).toBe("active");
    expect(created.gitAdminDir).toBe(join(dir, "repo.git", "worktrees", "ws-created"));
    expect(created.branch).toBe("workspace/a82f");
    expect(created.baseRevision).toBe("0123456");
    expect(created.updatedAt).toBe(clock.now());
    expect(registry.workspaces.listIncomplete()).toEqual([]);
  });

  it("records a failed creation", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-failed" });

    const failed = registry.workspaces.markFailed("ws-failed");
    expect(failed.creationState).toBe("failed");
    expect(registry.workspaces.listIncomplete()).toEqual([]);
  });

  it("keeps the creation intent recoverable after a simulated crash", () => {
    const dbPath = join(dir, "crash.db");
    const first = openRegistry(dbPath, { clock });
    const repository = first.repositories.upsert({
      commonDir: join(dir, "crash.git"),
      primaryPath: join(dir, "crash"),
    });
    first.workspaces.createIntent({
      id: "ws-crash",
      repositoryId: repository.id,
      kind: "root",
      provenance: "automatic",
      displayName: "provisional-crash",
      path: join(dir, "crash-worktree"),
    });
    // Crash: no markCreated, no chance to run cleanup.
    first.close();

    const recovered = openRegistry(dbPath, { clock });
    const incomplete = recovered.workspaces.listIncomplete({ repositoryId: repository.id });
    expect(incomplete.map((workspace) => workspace.id)).toEqual(["ws-crash"]);
    expect(must(incomplete[0]).creationState).toBe("intent");
    expect(must(incomplete[0]).path).toBe(join(dir, "crash-worktree"));
    recovered.close();
  });

  it("rejects a workspace for an unknown repository", () => {
    expect(() =>
      registry.workspaces.createIntent({
        id: "ws-orphan",
        repositoryId: "unknown-repository",
        kind: "root",
        provenance: "automatic",
        displayName: "orphan",
        path: join(dir, "orphan"),
      }),
    ).toThrow();
    expect(registry.workspaces.get("ws-orphan")).toBeNull();
  });
});

describe("workspace queries", () => {
  it("filters by repository, kind, lifecycle and provenance", () => {
    const repository = seedRepository();
    const other = seedRepository(join(dir, "other.git"), join(dir, "other"));
    seedWorkspace(repository.id, {
      id: "ws-root-auto",
      kind: "root",
      provenance: "automatic",
      lifecycle: "provisional",
    });
    seedWorkspace(repository.id, {
      id: "ws-root-manual",
      kind: "root",
      provenance: "manual",
      lifecycle: "active",
    });
    seedWorkspace(repository.id, {
      id: "ws-worker",
      kind: "worker",
      provenance: "delegated",
      lifecycle: "active",
    });
    seedWorkspace(other.id, {
      id: "ws-other",
      kind: "root",
      provenance: "external",
      lifecycle: "provisional",
    });

    expect(
      registry.workspaces.list({ repositoryId: repository.id }).map((entry) => entry.id),
    ).toEqual(["ws-root-auto", "ws-root-manual", "ws-worker"]);
    expect(registry.workspaces.list({ kind: "worker" }).map((entry) => entry.id)).toEqual([
      "ws-worker",
    ]);
    expect(registry.workspaces.list({ lifecycle: "active" }).map((entry) => entry.id)).toEqual([
      "ws-root-manual",
      "ws-worker",
    ]);
    expect(registry.workspaces.list({ lifecycle: ["active", "suspended"] })).toHaveLength(2);
    expect(registry.workspaces.list({ provenance: "manual" }).map((entry) => entry.id)).toEqual([
      "ws-root-manual",
    ]);
    expect(registry.workspaces.list({ provenance: "external" }).map((entry) => entry.id)).toEqual([
      "ws-other",
    ]);
  });

  it("reads a workspace back with every persisted field", () => {
    const repository = seedRepository();
    registry.workspaces.createIntent({
      id: "ws-full",
      repositoryId: repository.id,
      kind: "root",
      provenance: "manual",
      displayName: "full",
      namingSource: "manual",
      path: join(dir, "full"),
      branch: "workspace/full",
      baseRevision: "abc1234",
      parentWorkspaceId: null,
    });

    const workspace = must(registry.workspaces.get("ws-full"));
    expect(workspace.namingSource).toBe("manual");
    expect(workspace.branch).toBe("workspace/full");
    expect(workspace.baseRevision).toBe("abc1234");
    expect(workspace.parentWorkspaceId).toBeNull();
    expect(workspace.primaryOdd).toBeNull();
    expect(workspace.associatedOdds).toEqual([]);
    expect(workspace.activeOdd).toBeNull();
    expect(workspace.pendingMove).toBeNull();
    expect(workspace.gitAdminDir).toBeNull();
    expect(workspace.recoveryRevision).toBeNull();
    expect(workspace.closed).toBe(false);
  });

  it("links child workspaces to a parent workspace", () => {
    const repository = seedRepository();
    const parent = seedWorkspace(repository.id, { id: "ws-parent" });
    seedWorkspace(repository.id, {
      id: "ws-child",
      kind: "worker",
      provenance: "delegated",
      parentWorkspaceId: parent.id,
    });

    expect(
      registry.workspaces.list({ parentWorkspaceId: parent.id }).map((entry) => entry.id),
    ).toEqual(["ws-child"]);
  });
});

describe("workspace updates", () => {
  it("updates the lifecycle", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-life" });
    clock.advance(5);

    const suspended = registry.workspaces.setLifecycle("ws-life", "suspended");
    expect(suspended.lifecycle).toBe("suspended");
    expect(suspended.updatedAt).toBe(clock.now());
    expect(registry.workspaces.setLifecycle("ws-life", "archived").lifecycle).toBe("archived");
  });

  it("persists and clears the distinct closed state", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-closed" });

    const closed = registry.workspaces.setClosed("ws-closed", true);
    expect(closed.closed).toBe(true);
    expect(closed.lifecycle).toBe("active");
    expect(must(registry.workspaces.get("ws-closed")).closed).toBe(true);

    expect(registry.workspaces.setClosed("ws-closed", false).closed).toBe(false);
    expect(
      registry.workspaces.markCreated("ws-closed", { lifecycle: "active", closed: false }).closed,
    ).toBe(false);
  });

  it("renames with a naming source and leaves the previous name behind", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-name", displayName: "workspace-a82f" });

    const renamed = registry.workspaces.rename("ws-name", "odd-feature", "odd");
    expect(renamed.displayName).toBe("odd-feature");
    expect(renamed.namingSource).toBe("odd");
    expect(registry.workspaces.rename("ws-name", "manual-name").namingSource).toBe("manual");
    expect(must(registry.workspaces.get("ws-name")).displayName).toBe("manual-name");
  });

  it("appends path history on every move and never duplicates the current path", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-move", path: join(dir, "p0") });

    const moved = registry.workspaces.updatePath("ws-move", join(dir, "p1"), {
      branch: "workspace/moved",
    });
    expect(moved.path).toBe(join(dir, "p1"));
    expect(moved.previousPaths).toEqual([join(dir, "p0")]);
    expect(moved.branch).toBe("workspace/moved");

    const same = registry.workspaces.updatePath("ws-move", join(dir, "p1"));
    expect(same.previousPaths).toEqual([join(dir, "p0")]);

    const movedAgain = registry.workspaces.updatePath("ws-move", join(dir, "p2"));
    expect(movedAgain.previousPaths).toEqual([join(dir, "p0"), join(dir, "p1")]);
  });

  it("records and clears a pending move", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-pending" });

    const pending = registry.workspaces.setPendingMove("ws-pending", {
      toPath: join(dir, "identified", "odd-1"),
      toBranch: "workspace/odd-1",
    });
    expect(pending.pendingMove).toEqual({
      toPath: join(dir, "identified", "odd-1"),
      toBranch: "workspace/odd-1",
    });
    expect(registry.workspaces.setPendingMove("ws-pending", null).pendingMove).toBeNull();
  });

  it("stores ODD references independently of name and path", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-odd" });
    const primary = { path: "odd/tasks/feature.md", aliases: ["odd/tasks/old-feature.md"] };

    const identified = registry.workspaces.setOdd("ws-odd", { primaryOdd: primary });
    expect(identified.primaryOdd).toEqual(primary);
    expect(identified.displayName).toBe("provisional-ws-odd");

    const associated = registry.workspaces.setOdd("ws-odd", {
      associatedOdds: [primary, { path: "odd/tasks/other.md", aliases: [] }],
      activeOdd: "odd/tasks/other.md",
    });
    expect(associated.associatedOdds).toHaveLength(2);
    expect(associated.activeOdd).toBe("odd/tasks/other.md");
    expect(registry.workspaces.list({ activeOdd: "odd/tasks/other.md" })).toHaveLength(1);

    const cleared = registry.workspaces.setOdd("ws-odd", { primaryOdd: null, activeOdd: null });
    expect(cleared.primaryOdd).toBeNull();
    expect(cleared.activeOdd).toBeNull();
  });

  it("tracks activity timestamps and the recovery revision", () => {
    const repository = seedRepository();
    const workspace = seedWorkspace(repository.id, { id: "ws-activity" });
    expect(workspace.lastActivityAt).toBe(1_000);

    clock.advance(250);
    const touched = registry.workspaces.touch("ws-activity");
    expect(touched.lastActivityAt).toBe(1_250);

    clock.advance(250);
    expect(registry.workspaces.touch("ws-activity", clock.now() - 100).lastActivityAt).toBe(1_400);

    const recovered = registry.workspaces.setRecoveryRevision("ws-activity", "deadbee");
    expect(recovered.recoveryRevision).toBe("deadbee");
  });
});

describe("sessions and one-time identity", () => {
  function seedSession(id: string, repositoryId: string) {
    return registry.sessions.upsert({
      id,
      repositoryId,
      file: join(dir, "sessions", `${id}.jsonl`),
      name: null,
    });
  }

  it("upserts a session with a pending identity outcome", () => {
    const repository = seedRepository();
    const session = seedSession("s-1", repository.id);

    expect(session.identity).toBe("pending");
    expect(session.intendedTitle).toBeNull();
    expect(session.meaningful).toBe(false);
    expect(session.createdAt).toBe(clock.now());
  });

  it("preserves the identity outcome and creation time across upserts", () => {
    const repository = seedRepository();
    seedSession("s-2", repository.id);
    registry.sessions.compareAndSetIdentity("s-2", "pending", {
      outcome: "assigned",
      name: "bound-title",
    });

    clock.advance(100);
    const updated = registry.sessions.upsert({
      id: "s-2",
      repositoryId: repository.id,
      file: join(dir, "sessions", "moved.jsonl"),
      meaningful: true,
    });

    expect(updated.identity).toBe("assigned");
    expect(updated.name).toBe("bound-title");
    expect(updated.file).toBe(join(dir, "sessions", "moved.jsonl"));
    expect(updated.meaningful).toBe(true);
    expect(updated.createdAt).toBe(1_000);
    expect(updated.lastActivityAt).toBe(clock.now());
  });

  it("stores an explicit activity time exactly and defaults to now otherwise", () => {
    const repository = seedRepository();
    const created = registry.sessions.upsert({
      id: "s-activity",
      repositoryId: repository.id,
      lastActivityAt: 500,
    });
    expect(created.lastActivityAt).toBe(500);

    clock.advance(100);
    expect(
      registry.sessions.upsert({
        id: "s-activity",
        repositoryId: repository.id,
        lastActivityAt: 700,
      }).lastActivityAt,
    ).toBe(700);

    clock.advance(100);
    expect(
      registry.sessions.upsert({ id: "s-activity", repositoryId: repository.id }).lastActivityAt,
    ).toBe(clock.now());
  });

  it("never overwrites an existing identity through compare-and-set", () => {
    const repository = seedRepository();
    seedSession("s-3", repository.id);

    const assigned = registry.sessions.compareAndSetIdentity("s-3", "pending", {
      outcome: "assigned",
      name: "first-title",
    });
    expect(must(assigned).identity).toBe("assigned");
    expect(must(assigned).name).toBe("first-title");

    const secondAttempt = registry.sessions.compareAndSetIdentity("s-3", "pending", {
      outcome: "assigned",
      name: "second-title",
    });
    expect(secondAttempt).toBeNull();

    const stored = must(registry.sessions.get("s-3"));
    expect(stored.identity).toBe("assigned");
    expect(stored.name).toBe("first-title");
  });

  it("refuses a compare-and-set that would replace a user-assigned name", () => {
    const repository = seedRepository();
    registry.sessions.upsert({
      id: "s-4",
      repositoryId: repository.id,
      name: "user-title",
      identity: "preserved",
    });

    expect(
      registry.sessions.compareAndSetIdentity("s-4", "preserved", {
        outcome: "assigned",
        name: "generated-title",
      }),
    ).toBeNull();
    expect(must(registry.sessions.get("s-4")).name).toBe("user-title");
  });

  it("refuses to erase an assigned identity through compare-and-set", () => {
    const repository = seedRepository();
    registry.sessions.upsert({
      id: "s-7",
      repositoryId: repository.id,
      identity: "assigned",
      name: "Original",
    });

    // An identity that is already assigned is immutable, even when the caller matches it.
    expect(
      registry.sessions.compareAndSetIdentity("s-7", "assigned", {
        outcome: "unavailable",
        name: null,
      }),
    ).toBeNull();
    expect(
      registry.sessions.compareAndSetIdentity("s-7", "assigned", { outcome: "unavailable" }),
    ).toBeNull();

    const stored = must(registry.sessions.get("s-7"));
    expect(stored.identity).toBe("assigned");
    expect(stored.name).toBe("Original");
  });

  it("reuses the journal entry on a repeated begin and rejects a foreign journal id", () => {
    const repository = seedRepository();
    seedSession("s-8", repository.id);
    seedSession("s-9", repository.id);

    const first = registry.sessions.beginIdentityIntent("s-8", "title-eight");
    const retry = registry.sessions.beginIdentityIntent("s-8", "title-eight");
    expect(retry.journalId).toBe(first.journalId);
    expect(registry.journal.listIncomplete("session:s-8").map((entry) => entry.id)).toEqual([
      first.journalId,
    ]);

    const foreign = registry.sessions.beginIdentityIntent("s-9", "title-nine");
    expect(
      registry.sessions.completeIdentityIntent("s-8", foreign.journalId, {
        outcome: "assigned",
        name: "title-eight",
      }),
    ).toBeNull();

    expect(must(registry.sessions.get("s-8")).identity).toBe("pending");
    expect(must(registry.journal.get(foreign.journalId)).state).toBe("started");
    expect(registry.journal.listIncomplete("session:s-9").map((entry) => entry.id)).toEqual([
      foreign.journalId,
    ]);
  });

  it("journals the intended title before mutation and completes it once", () => {
    const repository = seedRepository();
    seedSession("s-5", repository.id);

    clock.advance(10);
    const intent = registry.sessions.beginIdentityIntent("s-5", "odd-feature-title");
    expect(intent.session.intendedTitle).toBe("odd-feature-title");

    const incomplete = registry.journal.listIncomplete(`session:s-5`);
    expect(incomplete.map((entry) => entry.id)).toEqual([intent.journalId]);
    expect(incomplete[0]?.operation).toBe("session_identity");
    expect(incomplete[0]?.payload).toEqual({
      sessionId: "s-5",
      intendedTitle: "odd-feature-title",
    });

    const completed = registry.sessions.completeIdentityIntent("s-5", intent.journalId, {
      outcome: "assigned",
      name: "odd-feature-title",
    });
    expect(must(completed).identity).toBe("assigned");
    expect(must(completed).name).toBe("odd-feature-title");
    expect(must(completed).intendedTitle).toBeNull();
    expect(registry.journal.listIncomplete(`session:s-5`)).toEqual([]);
  });

  it("leaves an interrupted identity journal incomplete and refuses to re-assign", () => {
    const repository = seedRepository();
    seedSession("s-6", repository.id);
    const intent = registry.sessions.beginIdentityIntent("s-6", "interrupted-title");

    // Interrupted before mutation: the journal entry stays started for recovery.
    expect(registry.journal.listIncomplete(`session:s-6`)).toHaveLength(1);
    expect(
      registry.sessions.completeIdentityIntent("s-6", intent.journalId, {
        outcome: "unavailable",
        name: null,
      }),
    ).not.toBeNull();
    expect(must(registry.sessions.get("s-6")).identity).toBe("unavailable");

    const late = registry.sessions.compareAndSetIdentity("s-6", "unavailable", {
      outcome: "assigned",
      name: "too-late",
    });
    expect(must(late).name).toBe("too-late");
  });

  it("lists sessions by repository", () => {
    const repository = seedRepository();
    const other = seedRepository(join(dir, "other.git"), join(dir, "other"));
    seedSession("s-a", repository.id);
    seedSession("s-b", repository.id);
    seedSession("s-c", other.id);

    expect(registry.sessions.list({ repositoryId: repository.id }).map((s) => s.id)).toEqual([
      "s-a",
      "s-b",
    ]);
  });
});

describe("session to workspace associations", () => {
  it("keeps the full history when a session moves between workspaces", () => {
    const repository = seedRepository();
    const first = seedWorkspace(repository.id, { id: "ws-one", path: join(dir, "one") });
    const second = seedWorkspace(repository.id, { id: "ws-two", path: join(dir, "two") });
    registry.sessions.upsert({ id: "s-move", repositoryId: repository.id });

    registry.associations.append({
      sessionId: "s-move",
      workspaceId: first.id,
      cwd: join(dir, "one"),
    });
    clock.advance(20);
    registry.associations.append({
      sessionId: "s-move",
      workspaceId: second.id,
      cwd: join(dir, "two"),
    });

    const history = registry.associations.listForSession("s-move");
    expect(history.map((entry) => entry.workspaceId)).toEqual(["ws-one", "ws-two"]);
    expect(history.map((entry) => entry.cwd)).toEqual([join(dir, "one"), join(dir, "two")]);
    expect(history[0]?.associatedAt).toBe(1_000);
    expect(history[1]?.associatedAt).toBe(1_020);
    expect(registry.associations.currentWorkspaceForSession("s-move")).toBe("ws-two");
  });

  it("preserves historical cwd aliases when the workspace path changes", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-legacy", path: join(dir, "legacy") });
    registry.sessions.upsert({ id: "s-legacy", repositoryId: repository.id });
    registry.associations.append({
      sessionId: "s-legacy",
      workspaceId: "ws-legacy",
      cwd: join(dir, "legacy"),
    });

    registry.workspaces.updatePath("ws-legacy", join(dir, "renamed"));

    const history = registry.associations.listForSession("s-legacy");
    expect(history.map((entry) => entry.cwd)).toEqual([join(dir, "legacy")]);
    expect(must(registry.workspaces.get("ws-legacy")).path).toBe(join(dir, "renamed"));
  });

  it("lets one workspace host many historical sessions", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-shared" });
    for (const id of ["s-old", "s-new"]) {
      registry.sessions.upsert({ id, repositoryId: repository.id });
      registry.associations.append({
        sessionId: id,
        workspaceId: "ws-shared",
        cwd: join(dir, "shared"),
      });
      clock.advance(10);
    }

    expect(
      registry.associations.listForWorkspace("ws-shared").map((entry) => entry.sessionId),
    ).toEqual(["s-old", "s-new"]);
    expect(registry.associations.listForSession("s-old")).toHaveLength(1);
  });

  it("rejects an association for a session that does not exist", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-orphan-assoc" });
    expect(() =>
      registry.associations.append({
        sessionId: "s-unknown",
        workspaceId: "ws-orphan-assoc",
        cwd: dir,
      }),
    ).toThrow();
    expect(registry.associations.listForWorkspace("ws-orphan-assoc")).toEqual([]);
  });
});

describe("session to ODD associations", () => {
  it("records a touch, upserts on repeat keeping first_at, and lists by workspace and session", () => {
    const repository = seedRepository();
    const workspace = seedWorkspace(repository.id, { id: "ws-odd" });
    const other = seedWorkspace(repository.id, { id: "ws-odd-other" });
    registry.sessions.upsert({ id: "s-odd", repositoryId: repository.id });
    registry.sessions.upsert({ id: "s-odd-2", repositoryId: repository.id });

    const first = registry.sessionOdds.record({
      sessionId: "s-odd",
      workspaceId: workspace.id,
      oddPath: "odd/tasks/feature.md",
    });
    expect(first).toEqual({
      sessionId: "s-odd",
      workspaceId: workspace.id,
      oddPath: "odd/tasks/feature.md",
      firstAt: 1_000,
      lastAt: 1_000,
    });

    clock.advance(30);
    const again = registry.sessionOdds.record({
      sessionId: "s-odd",
      workspaceId: workspace.id,
      oddPath: "odd/tasks/feature.md",
    });
    expect(again.firstAt).toBe(1_000);
    expect(again.lastAt).toBe(1_030);
    expect(registry.sessionOdds.listForWorkspace(workspace.id)).toHaveLength(1);

    clock.advance(10);
    registry.sessionOdds.record({
      sessionId: "s-odd",
      workspaceId: workspace.id,
      oddPath: "odd/tasks/second.md",
    });
    registry.sessionOdds.record({
      sessionId: "s-odd",
      workspaceId: other.id,
      oddPath: "odd/tasks/feature.md",
    });
    registry.sessionOdds.record({
      sessionId: "s-odd-2",
      workspaceId: workspace.id,
      oddPath: "odd/tasks/feature.md",
    });

    expect(registry.sessionOdds.listForSession("s-odd").map((row) => row.oddPath)).toEqual([
      "odd/tasks/feature.md",
      "odd/tasks/second.md",
      "odd/tasks/feature.md",
    ]);
    expect(registry.sessionOdds.listForWorkspace(workspace.id).map((row) => row.sessionId)).toEqual(
      ["s-odd", "s-odd", "s-odd-2"],
    );
    expect(registry.sessionOdds.listForWorkspace(other.id)).toHaveLength(1);
    expect(registry.sessionOdds.listForSession("missing")).toEqual([]);
  });

  it("rejects a touch for a session that does not exist", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-odd-orphan" });
    expect(() =>
      registry.sessionOdds.record({
        sessionId: "s-unknown",
        workspaceId: "ws-odd-orphan",
        oddPath: "odd/tasks/x.md",
      }),
    ).toThrow();
    expect(registry.sessionOdds.listForWorkspace("ws-odd-orphan")).toEqual([]);
  });

  it("removes session ODD touches with their session", () => {
    const repository = seedRepository();
    const workspace = seedWorkspace(repository.id, { id: "ws-odd-remove" });
    registry.sessions.upsert({ id: "s-odd-drop", repositoryId: repository.id });
    registry.sessionOdds.record({
      sessionId: "s-odd-drop",
      workspaceId: workspace.id,
      oddPath: "odd/tasks/x.md",
    });

    expect(registry.sessions.removeMany(["s-odd-drop"])).toEqual(["s-odd-drop"]);
    expect(registry.sessionOdds.listForSession("s-odd-drop")).toEqual([]);
    expect(registry.sessionOdds.listForWorkspace(workspace.id)).toEqual([]);
  });
});

describe("delegations", () => {
  it("correlates a delegation with its native task id", () => {
    const repository = seedRepository();
    const parent = seedWorkspace(repository.id, { id: "ws-parent" });
    const child = seedWorkspace(repository.id, {
      id: "ws-child",
      kind: "worker",
      provenance: "delegated",
      parentWorkspaceId: parent.id,
    });

    const delegation = registry.delegations.create({
      id: "d-1",
      taskId: "task-42",
      role: "worker",
      parentWorkspaceId: parent.id,
      childWorkspaceId: child.id,
      integrationStatus: "pending",
    });

    expect(delegation.executionStatus).toBe("queued");
    expect(delegation.attemptId).toBeTruthy();
    expect(must(registry.delegations.getByTaskId("task-42")).id).toBe("d-1");
    expect(registry.delegations.getByTaskId("task-unknown")).toBeNull();
    expect(registry.delegations.list({ parentWorkspaceId: parent.id })).toHaveLength(1);
  });

  it("removes sessions with their association history and leaves other rows alone", () => {
    const repository = seedRepository();
    const workspace = seedWorkspace(repository.id, { id: "ws-remove" });
    for (const id of ["keep", "drop"])
      registry.sessions.upsert({ id, repositoryId: repository.id });
    registry.associations.append({ sessionId: "keep", workspaceId: workspace.id, cwd: "/keep" });
    registry.associations.append({ sessionId: "drop", workspaceId: workspace.id, cwd: "/drop" });

    expect(registry.sessions.removeMany(["drop", "absent"])).toEqual(["drop"]);

    expect(registry.sessions.get("drop")).toBeNull();
    expect(registry.associations.listForSession("drop")).toEqual([]);
    expect(registry.sessions.get("keep")).not.toBeNull();
    expect(
      registry.associations.listForWorkspace(workspace.id).map((row) => row.sessionId),
    ).toEqual(["keep"]);
    expect(registry.sessions.removeMany([])).toEqual([]);
  });

  it("attaches a native task id to a delegation created before the launch", () => {
    const repository = seedRepository();
    const parent = seedWorkspace(repository.id, { id: "ws-parent-attach" });
    const delegation = registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    expect(delegation.taskId).toBeNull();

    const attached = registry.delegations.attachTask(delegation.id, "task-late");
    expect(attached.taskId).toBe("task-late");
    expect(must(registry.delegations.getByTaskId("task-late")).id).toBe(delegation.id);
    expect(registry.delegations.attachTask(delegation.id, "task-late").taskId).toBe("task-late");
  });

  it("rejects two delegations with the same task id", () => {
    const repository = seedRepository();
    const parent = seedWorkspace(repository.id, { id: "ws-parent-dup" });
    registry.delegations.create({
      taskId: "task-dup",
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    expect(() =>
      registry.delegations.create({
        taskId: "task-dup",
        role: "worker",
        parentWorkspaceId: parent.id,
      }),
    ).toThrow();
    expect(registry.delegations.list({ parentWorkspaceId: parent.id })).toHaveLength(1);
  });

  it("keeps execution status and integration status separate", () => {
    const repository = seedRepository();
    const parent = seedWorkspace(repository.id, { id: "ws-parent-status" });
    registry.delegations.create({
      id: "d-2",
      role: "worker",
      parentWorkspaceId: parent.id,
      integrationStatus: "pending",
    });

    clock.advance(10);
    const running = registry.delegations.setExecutionStatus("d-2", "running");
    expect(running.executionStatus).toBe("running");
    expect(running.integrationStatus).toBe("pending");

    const merged = registry.delegations.setIntegrationStatus("d-2", "merged");
    expect(merged.executionStatus).toBe("running");
    expect(merged.integrationStatus).toBe("merged");

    const succeeded = registry.delegations.setExecutionStatus("d-2", "succeeded");
    expect(succeeded.integrationStatus).toBe("merged");
    expect(succeeded.updatedAt).toBe(clock.now());
  });

  it("attaches the child workspace once it exists", () => {
    const repository = seedRepository();
    const parent = seedWorkspace(repository.id, { id: "ws-parent-attach" });
    registry.delegations.create({ id: "d-3", role: "worker", parentWorkspaceId: parent.id });
    const child = seedWorkspace(repository.id, {
      id: "ws-child-attach",
      kind: "worker",
      provenance: "delegated",
      parentWorkspaceId: parent.id,
    });

    const attached = registry.delegations.attachChild("d-3", child.id);
    expect(attached.childWorkspaceId).toBe("ws-child-attach");
    expect(registry.delegations.list({ childWorkspaceId: "ws-child-attach" })).toHaveLength(1);
  });
});

describe("snapshots and integrations", () => {
  it("keeps snapshots per workspace ordered by recency", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-snap" });

    registry.snapshots.create({
      id: "snap-1",
      workspaceId: "ws-snap",
      treeHash: "tree-1",
      commitHash: "commit-1",
      headRevision: "head-1",
    });
    clock.advance(10);
    registry.snapshots.create({
      id: "snap-2",
      workspaceId: "ws-snap",
      treeHash: "tree-2",
      commitHash: "commit-2",
    });

    expect(registry.snapshots.listForWorkspace("ws-snap").map((s) => s.id)).toEqual([
      "snap-1",
      "snap-2",
    ]);
    expect(must(registry.snapshots.latestForWorkspace("ws-snap")).id).toBe("snap-2");
    expect(must(registry.snapshots.get("snap-1")).headRevision).toBe("head-1");
    expect(must(registry.snapshots.get("snap-2")).headRevision).toBeNull();
  });

  it("records integrations and advances their status", () => {
    const repository = seedRepository();
    seedWorkspace(repository.id, { id: "ws-integration" });

    const integration = registry.integrations.create({
      id: "int-1",
      workspaceId: "ws-integration",
      status: "pending",
      sourceRevision: "abc",
      targetRevision: "def",
    });
    expect(integration.status).toBe("pending");

    clock.advance(10);
    const merged = registry.integrations.setStatus("int-1", "merged");
    expect(merged.status).toBe("merged");
    expect(merged.updatedAt).toBe(clock.now());
    expect(merged.sourceRevision).toBe("abc");
    expect(registry.integrations.listForWorkspace("ws-integration")).toHaveLength(1);
  });
});

describe("operation journal", () => {
  it("starts, completes and lists entries by scope", () => {
    const startedAt = clock.now();
    const id = registry.journal.start("workspace", "create", { workspaceId: "ws-j" });
    const started = must(registry.journal.get(id));
    expect(started.state).toBe("started");
    expect(started.scope).toBe("workspace");
    expect(started.operation).toBe("create");
    expect(started.payload).toEqual({ workspaceId: "ws-j" });
    expect(started.createdAt).toBe(startedAt);
    expect(started.updatedAt).toBe(startedAt);

    registry.journal.start("relocation", "move", { workspaceId: "ws-j" });

    expect(registry.journal.listIncomplete().map((entry) => entry.scope)).toEqual([
      "workspace",
      "relocation",
    ]);
    expect(registry.journal.listIncomplete("workspace")).toHaveLength(1);

    clock.advance(10);
    const completed = must(registry.journal.complete(id, { workspaceId: "ws-j", done: true }));
    expect(completed.state).toBe("completed");
    expect(completed.payload).toEqual({ workspaceId: "ws-j", done: true });
    expect(completed.updatedAt).toBe(clock.now());
    expect(registry.journal.listIncomplete("workspace")).toEqual([]);
    expect(registry.journal.listIncomplete()).toHaveLength(1);
  });

  it("records failures and rollbacks distinctly", () => {
    const failedId = registry.journal.start("workspace", "create", { workspaceId: "ws-f" });
    const rolledBackId = registry.journal.start("relocation", "move", { workspaceId: "ws-r" });

    expect(must(registry.journal.fail(failedId, { error: "git failed" })).state).toBe("failed");
    expect(must(registry.journal.rollBack(rolledBackId)).state).toBe("rolled_back");
    expect(registry.journal.listIncomplete()).toEqual([]);
    expect(registry.journal.list({ state: "failed" }).map((entry) => entry.id)).toEqual([failedId]);
  });

  it("keeps the original payload when completing without one", () => {
    const id = registry.journal.start("provision", "copy", { files: 3 });
    expect(must(registry.journal.complete(id)).payload).toEqual({ files: 3 });
    const bare = registry.journal.start("provision", "noop");
    expect(bare).toBeTypeOf("number");
    expect(must(registry.journal.get(bare)).payload).toBeNull();
  });

  it("survives a reopen for crash recovery", () => {
    const dbPath = join(dir, "journal.db");
    const first = openRegistry(dbPath, { clock });
    const id = first.journal.start("workspace", "create", { workspaceId: "ws-crash-journal" });
    first.close();

    const second = openRegistry(dbPath, { clock });
    const incomplete = second.journal.listIncomplete("workspace");
    expect(incomplete.map((entry) => entry.id)).toEqual([id]);
    expect(incomplete[0]?.payload).toEqual({ workspaceId: "ws-crash-journal" });
    second.close();
  });
});
