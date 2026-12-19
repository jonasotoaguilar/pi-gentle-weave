import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createRootWorkspace,
  forceCloseWorkspace,
  removeWorkspace,
} from "../../../lib/lifecycle/index.ts";
import { openRegistry, type Registry } from "../../../lib/registry/index.ts";
import { loadManagerData } from "../../../lib/tui/loader.ts";
import { commitAll, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../lifecycle/helpers.ts";

const ODD_PATH = "odd/tasks/feature.md";

function oddMarkdown(statuses: readonly string[]): string {
  return [
    "# Feature",
    "",
    "## Specs",
    "",
    "- S1: something",
    "",
    "## Tasks",
    "",
    "| ID | Specs | Work | Route | Status |",
    "|---|---|---|---|---|",
    ...statuses.map((status, index) => `| T${index + 1} | S1 | work | inline | ${status} |`),
    "",
  ].join("\n");
}

describe("panel loader tags, closed workspaces and ODDs", () => {
  let fixture: LifecycleFixture;

  beforeEach(async () => {
    fixture = await setupLifecycle();
    // This suite pins per-worktree ODD completion tags: track odd/ so each worktree keeps its
    // own real odd/ instead of sharing the primary via the unversioned-odd symlink.
    await writeFileAt(fixture.repo, "odd/tasks/.keep", "");
    await commitAll(fixture.repo, "version odd tasks");
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  async function oddWorkspace(name: string, statuses: readonly string[]) {
    const workspace = await createRootWorkspace(fixture.context({ name }));
    fixture.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: ODD_PATH, aliases: [] },
      activeOdd: ODD_PATH,
    });
    await writeFileAt(workspace.path, ODD_PATH, oddMarkdown(statuses));
    await commitAll(workspace.path, "record ODD");
    // A started associated session so the row is listed (S5).
    fixture.registry.sessions.upsert({
      id: `s-${name}`,
      repositoryId: repoId(),
      name: `chat ${name}`,
    });
    fixture.registry.associations.append({
      sessionId: `s-${name}`,
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    fixture.registry.sessionOdds.record({
      sessionId: `s-${name}`,
      workspaceId: workspace.id,
      oddPath: ODD_PATH,
    });
    return fixture.registry.workspaces.get(workspace.id) ?? workspace;
  }

  function repoId() {
    const repo = fixture.registry.repositories.list()[0];
    if (repo === undefined) throw new Error("no repository");
    return repo.id;
  }

  function load() {
    return loadManagerData({
      registry: fixture.registry,
      repositoryId: repoId(),
      sessionId: "session-current",
      currentWorkspaceId: null,
      now: () => Date.now(),
      probeGit: false,
      configHome: join(fixture.stateDir, "no-agent-status"),
    });
  }

  it("computes active, finished and close tags and leaves the primary checkout untagged", async () => {
    const active = await oddWorkspace("active-work", ["done", "todo"]);
    const finished = await oddWorkspace("finished-work", ["done", "done"]);
    const closed = await oddWorkspace("closed-work", ["done", "done"]);
    await forceCloseWorkspace({
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      workspaceId: closed.id,
    });

    const data = await load();
    const byId = new Map(data.workspaces.map((row) => [row.workspaceId ?? row.id, row]));
    expect(byId.get(active.id)?.tags).toMatchObject({
      active: true,
      finished: false,
      close: false,
    });
    expect(byId.get(finished.id)?.tags).toMatchObject({
      active: false,
      finished: true,
      close: false,
    });
    const closedRow = byId.get(closed.id);
    expect(closedRow?.closed).toBe(true);
    expect(closedRow?.status).toBe("active");
    expect(closedRow?.tags).toMatchObject({ active: false, finished: true, close: true });
    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.tags).toEqual({ active: false, finished: false, close: false, tags: [] });
    expect(closedRow?.directoryExists).toBe(false);
  });

  it("keeps closed workspace ODDs and sessions under it, never moving sessions to primary", async () => {
    const workspace = await oddWorkspace("closed-odd", ["done", "todo"]);
    fixture.registry.sessions.upsert({
      id: "session-closed",
      repositoryId: repoId(),
      name: "closed conversation",
    });
    fixture.registry.associations.append({
      sessionId: "session-closed",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    await removeWorkspace({
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      workspaceId: workspace.id,
      force: true,
    });
    expect(existsSync(workspace.path)).toBe(false);

    const data = await load();
    const closed = data.workspaces.find((row) => row.workspaceId === workspace.id);
    expect(closed?.oddTitle).toBe("Feature");
    expect(closed?.odds[0]?.path).toBe(ODD_PATH);
    expect(closed?.odds[0]?.progress).toBe("1/2 tasks");
    expect(closed?.sessions.map((session) => session.id)).toContain("session-closed");
    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.sessions.map((session) => session.id)).not.toContain("session-closed");
  });

  it("shows sessions with no ODD association under the primary checkout", async () => {
    await createRootWorkspace(fixture.context({ name: "some-work" }));
    fixture.registry.sessions.upsert({
      id: "session-no-odd",
      repositoryId: repoId(),
      name: "unassociated conversation",
    });

    const data = await load();
    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.sessions.map((session) => session.id)).toEqual(["session-no-odd"]);
  });

  it("lists the live current session under the primary checkout immediately, before it is named or started", async () => {
    await createRootWorkspace(fixture.context({ name: "some-work" }));
    fixture.registry.sessions.upsert({ id: "session-current", repositoryId: repoId() });

    const data = await load();
    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.sessions.map((session) => session.id)).toEqual(["session-current"]);
    expect(primary?.sessions[0]).toMatchObject({ isCurrent: true });
  });

  it("moves the live current session to the workspace once an ODD association exists, even before it is started", async () => {
    const workspace = await oddWorkspace("moved-work", ["done", "todo"]);
    fixture.registry.sessions.upsert({ id: "session-current", repositoryId: repoId() });
    fixture.registry.associations.append({
      sessionId: "session-current",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    fixture.registry.sessionOdds.record({
      sessionId: "session-current",
      workspaceId: workspace.id,
      oddPath: ODD_PATH,
    });

    const data = await loadManagerData({
      registry: fixture.registry,
      repositoryId: repoId(),
      sessionId: "session-current",
      currentWorkspaceId: workspace.id,
      now: () => Date.now(),
      probeGit: false,
      configHome: join(fixture.stateDir, "no-agent-status"),
    });
    const row = data.workspaces.find((candidate) => candidate.workspaceId === workspace.id);
    expect(row?.sessions.map((session) => session.id)).toContain("session-current");
    expect(row?.sessions.find((session) => session.id === "session-current")?.isCurrent).toBe(true);
    const primary = data.workspaces.find((candidate) => candidate.isPrimaryCheckout === true);
    expect(primary?.sessions.map((session) => session.id)).not.toContain("session-current");
  });
});

describe("panel loader live markers", () => {
  let stateDir: string;
  let registry: Registry;
  let currentRepo: string;
  let otherRepo: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "panel-live-followup-"));
    registry = openRegistry(join(stateDir, "registry.db"));
    currentRepo = registry.repositories.upsert({
      commonDir: join(stateDir, "a/.git"),
      primaryPath: join(stateDir, "a"),
    }).id;
    otherRepo = registry.repositories.upsert({
      commonDir: join(stateDir, "b/.git"),
      primaryPath: join(stateDir, "b"),
    }).id;
  });

  afterEach(async () => {
    registry.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  function makeWorkspace(repositoryId: string, name: string) {
    const path = join(stateDir, "worktrees", name);
    mkdirSync(path, { recursive: true });
    const created = registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId,
        kind: "root",
        provenance: "manual",
        displayName: name,
        path,
        branch: `workspace/${name}`,
      }).id,
      { lifecycle: "active" },
    );
    registry.workspaces.setOdd(created.id, {
      primaryOdd: { path: "odd/tasks/feature.md", aliases: [] },
      activeOdd: "odd/tasks/feature.md",
    });
    // A readable doc: these live-marker tests are not about phantom ODDs (S2).
    mkdirSync(join(path, "odd/tasks"), { recursive: true });
    writeFileSync(
      join(path, "odd/tasks/feature.md"),
      "# Feature\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | todo |\n",
      "utf8",
    );
    return registry.workspaces.get(created.id) ?? created;
  }

  it("marks only the bound workspace current when the current session is associated with several workspaces", async () => {
    const first = makeWorkspace(currentRepo, "first");
    const second = makeWorkspace(currentRepo, "second");
    registry.sessions.upsert({ id: "s-current", repositoryId: currentRepo, name: "current" });
    registry.associations.append({
      sessionId: "s-current",
      workspaceId: first.id,
      cwd: first.path,
    });
    registry.associations.append({
      sessionId: "s-current",
      workspaceId: second.id,
      cwd: second.path,
    });

    const data = await loadManagerData({
      registry,
      repositoryId: currentRepo,
      sessionId: "s-current",
      currentWorkspaceId: first.id,
      now: () => Date.now(),
      probeGit: false,
      configHome: join(stateDir, "no-agent-status"),
    });
    const byId = new Map(data.workspaces.map((row) => [row.workspaceId ?? row.id, row]));
    expect(byId.get(first.id)?.isCurrent).toBe(true);
    expect(byId.get(second.id)?.isCurrent).toBe(false);
    expect(byId.get(first.id)?.sessions[0]?.isCurrent).toBe(true);
    expect(byId.get(second.id)?.sessions[0]?.isCurrent).toBe(false);
    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.isCurrent).toBe(false);
  });

  it("does not keep a workspace current when the session now sits in the primary checkout", async () => {
    const old = makeWorkspace(currentRepo, "old");
    registry.sessions.upsert({ id: "s-current", repositoryId: currentRepo, name: "current" });
    registry.associations.append({
      sessionId: "s-current",
      workspaceId: old.id,
      cwd: old.path,
    });

    const data = await loadManagerData({
      registry,
      repositoryId: currentRepo,
      sessionId: "s-current",
      currentWorkspaceId: null,
      now: () => Date.now(),
      probeGit: false,
      configHome: join(stateDir, "no-agent-status"),
    });
    const oldRow = data.workspaces.find((row) => row.workspaceId === old.id);
    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(oldRow?.isCurrent).toBe(false);
    expect(oldRow?.sessions[0]?.isCurrent).toBe(false);
    expect(primary?.isCurrent).toBe(true);
  });

  it("marks multiple rows orange for another live session associated with several workspaces", async () => {
    const first = makeWorkspace(currentRepo, "first");
    const second = makeWorkspace(currentRepo, "second");
    registry.sessions.upsert({ id: "s-other", repositoryId: currentRepo, name: "other" });
    registry.associations.append({
      sessionId: "s-other",
      workspaceId: first.id,
      cwd: first.path,
    });
    registry.associations.append({
      sessionId: "s-other",
      workspaceId: second.id,
      cwd: second.path,
    });
    const status = new Map([
      [
        second.path,
        {
          state: "working" as const,
          // Another live Pi is another process: this one is the panel's own process.
          pid: process.ppid,
          cwd: second.path,
          taskTitle: null,
          sessionId: "s-other",
          updatedAt: Date.now(),
        },
      ],
    ]);

    const data = await loadManagerData({
      registry,
      repositoryId: currentRepo,
      sessionId: "s-current",
      currentWorkspaceId: null,
      now: () => Date.now(),
      probeGit: false,
      agentStatus: status,
    });
    const byId = new Map(data.workspaces.map((row) => [row.workspaceId ?? row.id, row]));
    expect(byId.get(first.id)?.open).toBe(true);
    expect(byId.get(second.id)?.open).toBe(true);
    expect(byId.get(first.id)?.sessions[0]?.open).toBe(true);
    expect(byId.get(second.id)?.sessions[0]?.open).toBe(true);
    // The primary checkout stays current/blue only when the session sits there.
    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.isCurrent).toBe(true);
    expect(byId.get(first.id)?.isCurrent).toBe(false);
  });

  it("marks another project's primary checkout as not current while the session sits in this project", async () => {
    const data = await loadManagerData({
      registry,
      repositoryId: currentRepo,
      sessionId: "s-current",
      currentWorkspaceId: null,
      allProjects: true,
      now: () => Date.now(),
      probeGit: false,
      configHome: join(stateDir, "no-agent-status"),
    });
    const current = data.workspaces.find((row) => row.repositoryId === currentRepo);
    const other = data.workspaces.find((row) => row.repositoryId === otherRepo);
    expect(current?.isCurrent).toBe(true);
    expect(other?.isCurrent).toBe(false);
  });
});
