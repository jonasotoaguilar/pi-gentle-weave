import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { diagnosticsLines } from "../../lib/manager.ts";
import { createManagerActions } from "../../lib/tui/index.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakePi } from "./fake.ts";

let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;

beforeEach(async () => {
  fixture = await setupLifecycle();
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await fixture.cleanup();
});

interface Started {
  extension: InstalledExtension;
  pi: FakePi;
  ctx: ReturnType<typeof createFakeContext>;
}

async function startInPrimary(settings: unknown = {}): Promise<Started> {
  const pi = createFakePi({ settings });
  installed = install(pi, { stateDir: fixture.stateDir });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { extension: installed, pi, ctx };
}

function commandHandler(pi: FakePi, name: string) {
  const command = pi.commands.get(name);
  if (command === undefined) throw new Error(`command not registered: ${name}`);
  return command.handler;
}

/** The panel's actions, driven directly: every workspace operation lives behind them now. */
function actionsOf(extension: InstalledExtension) {
  const state = extension.state();
  if (state === null) throw new Error("the extension did not bootstrap");
  return createManagerActions(state);
}

describe("workspace command surface", () => {
  it("registers /workspace and the read-only /workspace-status", async () => {
    const { pi } = await startInPrimary();
    expect([...pi.commands.keys()]).toEqual(["workspace", "workspace-status"]);
  });

  it("alt+e runs /workspace, and waits while a turn is running", async () => {
    const { pi, ctx } = await startInPrimary();
    const shortcut = pi.shortcuts.get("alt+e");
    expect(shortcut).toBeDefined();

    shortcut?.handler({ ...ctx, isIdle: () => false });
    expect(pi.userMessages).toEqual([]);
    expect(ctx.notifications.at(-1)?.message).toContain("wait for the current turn");

    shortcut?.handler({ ...ctx, isIdle: () => true });
    expect(pi.userMessages).toEqual([{ text: "/workspace", expandPromptTemplates: true }]);
  });

  it("/workspace-status prints the diagnostics report and changes nothing", async () => {
    const { pi, ctx } = await startInPrimary();
    const before = fixture.registry.workspaces.list().length;

    await commandHandler(pi, "workspace-status")("", ctx);

    const report = ctx.notifications.at(-1)?.message ?? "";
    expect(report).toContain("pi-workspaces status");
    expect(report).toContain("session.mapping: unbound");
    expect(fixture.registry.workspaces.list()).toHaveLength(before);
  });

  it("/workspace opens the manager seam and shows the registry list", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const { pi, ctx } = await startInPrimary();

    await commandHandler(pi, "workspace")("", ctx);

    const report = ctx.notifications.map((notice) => notice.message).join("\n");
    expect(report).toContain(workspace.displayName);
    expect(report).toContain(workspace.path);
    expect(report).toContain("showing the registry list instead");
  });

  it("/workspace opens the panel for an argument instead of routing anything", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const { pi, ctx } = await startInPrimary();

    await commandHandler(pi, "workspace")("__route unknown-nonce", ctx);

    const report = ctx.notifications.map((notice) => notice.message).join("\n");
    expect(report).toContain(workspace.displayName);
    expect(report).toContain("showing the registry list instead");
    expect(pi.userMessages).toHaveLength(0);
  });

  it("the command explains the disabled switch instead of creating anything", async () => {
    const pi = createFakePi({ settings: { piWorkspaces: { enabled: false } } });
    installed = install(pi, { stateDir: fixture.stateDir });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await commandHandler(pi, "workspace")("", ctx);

    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(ctx.notifications[0]?.message).toContain("disabled");
  });
});

describe("panel actions", () => {
  it("the status report covers capabilities, mapping, leases, integrations and versions", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    fixture.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: workspace.id,
      executionStatus: "succeeded",
      integrationStatus: "pending",
    });

    const { extension } = await startInPrimary();
    const report = diagnosticsLines(extension.state() as never).join("\n");

    expect(report).toContain("target.pi: ");
    expect(report).toContain("target.gentleShell: ");
    expect(report).toContain("adapter.capability.toolCallMutation:");
    expect(report).toContain("adapter.capability.completionHook: unsupported");
    expect(report).toContain("session.mapping: unbound");
    expect(report).toContain("workspace.id: <none>");
    expect(report).toContain("workspace.lease: ");
    expect(report).toContain("integration.count: 1");
    expect(report).toContain("config.enabled: yes");
    expect(report).toContain("journal.count: ");
    expect(report).toContain("unavailable:");
    expect(report).toContain("recovery actions:");
  });

  it("N creates a durable named workspace", async () => {
    const { extension } = await startInPrimary();
    const before = fixture.registry.workspaces.list().length;

    const result = await actionsOf(extension).createWorkspace({ name: "alpha", base: null });

    const created = fixture.registry.workspaces
      .list()
      .find((workspace) => workspace.displayName.startsWith("alpha"));
    expect(result.ok, result.message).toBe(true);
    expect(created?.namingSource).toBe("manual");
    expect(fixture.registry.workspaces.list()).toHaveLength(before + 1);
    expect(result.message).toContain(created?.path ?? "");
  });

  it("N creates the workspace and plans a switch into a new conversation there", async () => {
    const { extension } = await startInPrimary();
    const state = extension.state();
    if (state === null) throw new Error("not bootstrapped");
    const planned: string[] = [];
    const actions = createManagerActions(state, {
      resume: (file) => planned.push(`resume:${file}`),
      startConversation: (id, name) => planned.push(`start:${id}:${name}`),
    });

    const result = await actions.createWorkspace({ name: "alpha", base: null });

    const created = fixture.registry.workspaces
      .list()
      .find((workspace) => workspace.displayName.startsWith("alpha"));
    expect(result.ok, result.message).toBe(true);
    expect(created).toBeDefined();
    expect(planned).toEqual([`start:${created?.id}:${created?.displayName}`]);
    expect(result.message).toContain("switching into it");
  });

  it("Enter on a workspace resumes its latest conversation, or starts one when it has none", async () => {
    const withSession = await createRootWorkspace(fixture.context());
    const empty = await createRootWorkspace(fixture.context());
    fixture.registry.sessions.upsert({
      id: "old-session",
      repositoryId: withSession.repositoryId,
      file: "/tmp/old-session.jsonl",
      name: "earlier work",
      meaningful: true,
    });
    fixture.registry.associations.append({
      sessionId: "old-session",
      workspaceId: withSession.id,
      cwd: withSession.path,
    });
    const { extension } = await startInPrimary();
    const state = extension.state();
    if (state === null) throw new Error("not bootstrapped");
    const planned: string[] = [];
    const actions = createManagerActions(state, {
      resume: (file, label) => planned.push(`resume:${file}:${label}`),
      startConversation: (id) => planned.push(`start:${id}`),
    });

    const resumed = await actions.openWorkspace(withSession.id);
    const started = await actions.openWorkspace(empty.id);

    expect(resumed.ok, resumed.message).toBe(true);
    expect(started.ok, started.message).toBe(true);
    expect(planned).toEqual([`resume:/tmp/old-session.jsonl:earlier work`, `start:${empty.id}`]);
  });

  it("Enter on an unknown workspace refuses without planning a switch", async () => {
    const { extension } = await startInPrimary();
    const state = extension.state();
    if (state === null) throw new Error("not bootstrapped");
    const planned: string[] = [];
    const actions = createManagerActions(state, {
      resume: () => planned.push("resume"),
      startConversation: () => planned.push("start"),
    });

    const result = await actions.openWorkspace("nope");

    expect(result.ok).toBe(false);
    expect(planned).toEqual([]);
  });

  it("N rejects an unknown base without creating anything", async () => {
    const { extension } = await startInPrimary();
    const before = fixture.registry.workspaces.list().length;

    const result = await actionsOf(extension).createWorkspace({
      name: "Named workspace",
      base: "does-not-exist",
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("base ref not found");
    expect(fixture.registry.workspaces.list()).toHaveLength(before);
  });

  it("C previews and protects a manual workspace", async () => {
    await createRootWorkspace(fixture.context());
    const { extension } = await startInPrimary();
    const before = fixture.registry.workspaces.list().length;

    const preview = await actionsOf(extension).previewCleanup("project");

    expect(preview.ok, preview.message).toBe(true);
    expect(preview.message).toContain("protected=1");
    expect(fixture.registry.workspaces.list()).toHaveLength(before);
    expect(fixture.registry.workspaces.list().every((w) => w.lifecycle !== "archived")).toBe(true);
  });
});
