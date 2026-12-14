import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireLease,
  getLease,
  heartbeatLease,
  openRegistry,
  processStartMarker,
  type Registry,
  StaleFenceError,
} from "../../lib/registry/index.ts";
import { createManagerActions } from "../../lib/tui/index.ts";
import { actionBar } from "../../lib/tui/view.ts";
import { createStubAdapter, runtimeState } from "./fake.ts";
import { fakeActions, harness, managerData, workspaceRow } from "./tui/helpers.ts";

const KEY = { up: "\u001b[A", down: "\u001b[B", enter: "\r", escape: "\u001b" };

describe("panel ODD rows and agent state glyphs", () => {
  it("labels a row with its ODD title and shows the workspace name", () => {
    const view = harness({
      data: managerData({
        workspaces: [workspaceRow({ displayName: "panel-fix", oddTitle: "Panel rows for ODDs" })],
      }),
    });
    expect(view.render()).toContain("Panel rows for ODDs · panel-fix");
  });

  it("marks a workspace as open when a live Pi has it, and hollow when nobody does", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({ id: "ws-open", displayName: "open-ws", open: true }),
          workspaceRow({ id: "ws-closed", displayName: "closed-ws", open: false }),
        ],
      }),
    });
    const rendered = view.render();
    // The dot says one thing: whether a live Pi has it open. Idle versus working is not shown.
    expect(rendered).toMatch(/● open-ws/);
    expect(rendered).toMatch(/○ closed-ws/);
    expect(rendered).not.toContain("idle");
    expect(rendered).not.toContain("working");
  });

  it("summarises delegations under the parent row detail", () => {
    const view = harness({
      data: managerData({
        workspaces: [workspaceRow({ displayName: "panel-fix", delegationCount: 2 })],
      }),
    });
    expect(view.render()).toContain("2 delegations");
  });

  it("does not repeat the agent state in the footer legend", () => {
    const bar = actionBar(
      {
        showInactive: false,
        pane: "workspaces",
        workspaceIndex: 0,
        sessionIndex: 0,
        allProjects: false,
      },
      { kind: "managed", workspace: workspaceRow({ agentState: "working" }) },
    ).join("\n");
    expect(bar).not.toContain("working");
    expect(bar).not.toContain("blocked");
    expect(bar).not.toContain("idle");
  });
});

describe("panel legend offers only usable keys", () => {
  it("offers restore, not suspend/rename/archive, on a recovery row", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({}),
          workspaceRow({ id: "ws-old", displayName: "archived-ws", status: "archived" }),
        ],
      }),
      initial: { showInactive: true },
    });
    const rendered = view.render();
    expect(rendered).toContain("[Enter] restore");
    expect(rendered).not.toContain("[D] archive");
    expect(rendered).not.toContain("[R] rename");
  });

  it("offers takeover instead of open on an idle-held row", () => {
    const held = workspaceRow({
      id: "ws-held",
      displayName: "held-ws",
      agentState: "idle",
      leaseOwnerSessionId: "other-session",
      takeoverIdle: true,
    });
    const view = harness({ data: managerData({ workspaces: [held] }) });
    const rendered = view.render();
    expect(rendered).toContain("[Enter] take over");
    expect(rendered).not.toContain("[Enter] open");
  });
});

describe("panel takeover flow", () => {
  it("confirms before calling the takeover action and does nothing on cancel", async () => {
    const held = workspaceRow({
      id: "ws-held",
      displayName: "held-ws",
      agentState: "idle",
      leaseOwnerSessionId: "other-session",
      takeoverIdle: true,
    });
    const actions = fakeActions();
    actions.takeoverLease = async (id: string) => {
      actions.calls.push(`takeoverLease:${id}`);
      return { ok: true, message: "released" };
    };
    const view = harness({ data: managerData({ workspaces: [held] }), actions });

    view.input(KEY.enter);
    expect(view.render()).toContain("Take over");
    expect(view.calls).toEqual([]);
    view.input("n");
    expect(view.calls).toEqual([]);

    view.input(KEY.enter);
    view.input("y");
    await view.settle();
    expect(view.calls).toContain("takeoverLease:ws-held");
  });
});

describe("takeover lease action", () => {
  let stateDir: string;
  let registry: Registry;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "panel-takeover-"));
    registry = openRegistry(join(stateDir, "registry.db"));
  });

  afterEach(async () => {
    registry.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  function makeWorkspace(name: string) {
    const repo = registry.repositories.upsert({
      commonDir: join(stateDir, "repo/.git"),
      primaryPath: join(stateDir, "repo"),
    });
    const path = join(stateDir, "worktrees", name);
    mkdirSync(path, { recursive: true });
    return registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId: repo.id,
        kind: "root",
        provenance: "manual",
        displayName: name,
        path,
      }).id,
      { lifecycle: "active" },
    );
  }

  function actions() {
    const repo = registry.repositories.list()[0];
    if (!repo) throw new Error("no repository");
    return createManagerActions(
      runtimeState({
        adapter: createStubAdapter(),
        binding: { kind: "primary", primaryPath: join(stateDir, "repo") },
        registry,
        repository: {
          id: repo.id,
          commonDir: repo.commonDir,
          topLevel: join(stateDir, "repo"),
          primaryPath: join(stateDir, "repo"),
        },
        stateDir,
        sessionId: "session-current",
      }),
    );
  }

  it("takes over an idle live owner by fencing it, never by deleting its row", async () => {
    const ws = makeWorkspace("held-live");
    const lease = acquireLease(
      ws.id,
      {
        sessionId: "other-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: registry.dbPath },
    );

    const result = await actions().takeoverLease?.(ws.id);
    expect(result?.ok, result?.message).toBe(true);
    expect(result?.message).toContain("took over");

    const taken = getLease(ws.id, { dbPath: registry.dbPath });
    expect(taken?.ownerSessionId).toBe("session-current");
    expect(taken?.generation).toBeGreaterThan(lease.generation);
    // The displaced session loses the lease on its next renewal instead of writing behind us.
    expect(() => heartbeatLease(ws.id, lease.generation, { dbPath: registry.dbPath })).toThrow(
      StaleFenceError,
    );
  });

  it("releases a dead owner's lease through the registry lease API", async () => {
    const ws = makeWorkspace("held-dead");
    const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
    const deadPid = child.pid ?? 999_999;
    const lease = acquireLease(
      ws.id,
      {
        sessionId: "gone-session",
        pid: deadPid,
        startMarker: null,
      },
      { dbPath: registry.dbPath },
    );

    const result = await actions().takeoverLease?.(ws.id);
    expect(result?.ok, result?.message).toBe(true);
    expect(result?.message).toContain("released");
    expect(getLease(ws.id, { dbPath: registry.dbPath })).toBeNull();
    expect(lease.generation).toBeGreaterThan(0);
  });
});
