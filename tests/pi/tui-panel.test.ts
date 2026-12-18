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
import { fakeActions, harness, managerData, sessionRow, workspaceRow } from "./tui/helpers.ts";

const KEY = { up: "\u001b[A", down: "\u001b[B", enter: "\r", escape: "\u001b" };

describe("panel ODD rows and agent state glyphs", () => {
  it("shows only the worktree name in the list and the right title, branch only in detail", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            displayName: "panel-fix",
            branch: "feat/panel-fix",
            oddTitle: "Panel rows for ODDs",
          }),
        ],
      }),
    });
    const rendered = view.render();
    expect(rendered).toContain("panel-fix");
    expect(rendered).not.toContain("Panel rows for ODDs");
    expect(rendered).toMatch(/branch\s+feat\/panel-fix/);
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

  it("hides the candidates section when the workspace has no candidates", () => {
    const view = harness({
      data: managerData({ workspaces: [workspaceRow({ displayName: "panel-fix" })] }),
    });
    expect(view.render()).not.toContain("candidates");
  });

  it("does not repeat the agent state in the footer legend", () => {
    const bar = actionBar(
      {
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
  it("shows open and a compact lease warning icon on a row another session holds", () => {
    const held = workspaceRow({
      id: "ws-held",
      displayName: "held-ws",
      agentState: "idle",
      lease: "another session",
      leaseOwnerSessionId: "other-session",
      takeoverIdle: true,
    });
    const view = harness({ data: managerData({ workspaces: [held] }) });
    const rendered = view.render();
    expect(rendered).toContain("[enter] files");
    expect(rendered).not.toContain("[enter] take over");
    expect(rendered).toContain("⚠");
    expect(rendered).not.toContain("another session is writing here");
  });
});

describe("panel lease guard", () => {
  it("blocks resuming a conversation while another session is working in that workspace", async () => {
    const held = workspaceRow({
      id: "ws-held",
      displayName: "held-ws",
      agentState: "idle",
      lease: "another session",
      leaseOwnerSessionId: "other-session",
      takeoverIdle: true,
      sessions: [
        sessionRow({ id: "s-old", name: "Old conversation" }),
        sessionRow({ id: "s-current-open", name: "Other live", open: true }),
      ],
      sessionCount: 2,
    });
    const view = harness({ data: managerData({ workspaces: [held] }) });
    view.input("\t");
    expect(view.render()).not.toContain("[enter] resume");
    view.input(KEY.enter);
    const rendered = view.render();
    expect(rendered).not.toContain("another session is already working in workspace held-ws");
    expect(rendered).not.toContain("blocked to avoid collisions");
    expect(view.calls).toEqual([]);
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

  it("does not reject panel integrate/discard only because the session is not bound to a root workspace", async () => {
    makeWorkspace("dummy");
    const discard = await actions().discardIntegration("missing-integration");
    expect(discard.ok).toBe(false);
    expect(discard.message).not.toContain("root workspace's decision");
    const integrate = await actions().integrateIntegration("missing-integration");
    expect(integrate.ok).toBe(false);
    expect(integrate.message).not.toContain("root workspace's decision");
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

  it("hides close for a workspace with a live session and refuses to close it", () => {
    const busy = workspaceRow({
      id: "ws-busy",
      displayName: "busy-ws",
      open: true,
    });
    const view = harness({ data: managerData({ workspaces: [busy] }) });
    expect(view.render()).not.toContain("[x] close");
    view.input("X");
    expect(view.render()).toContain("cannot close workspace busy-ws");
    expect(view.render()).toContain("a session is working there");
    expect(view.calls).toEqual([]);
  });
});
