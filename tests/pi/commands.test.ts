import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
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

describe("workspace commands", () => {
  it("/workspace-status reports capabilities, mapping, leases, integrations and versions", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const delegation = fixture.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: workspace.id,
      executionStatus: "succeeded",
      integrationStatus: "pending",
    });
    expect(delegation.integrationStatus).toBe("pending");

    const { pi, ctx } = await startInPrimary();
    await commandHandler(pi, "workspace-status")("", ctx);

    const report = ctx.notifications.map((notice) => notice.message).join("\n");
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

  it("/workspace opens the manager seam and shows the registry list", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const { pi, ctx } = await startInPrimary();

    await commandHandler(pi, "workspace")("", ctx);

    const report = ctx.notifications.map((notice) => notice.message).join("\n");
    expect(report).toContain(workspace.displayName);
    expect(report).toContain(workspace.path);
    expect(report).toContain("showing the registry list instead");
  });

  it("/workspace opens the panel when its argument is not a held route", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const { pi, ctx } = await startInPrimary();

    await commandHandler(pi, "workspace")("__route unknown-nonce", ctx);

    const report = ctx.notifications.map((notice) => notice.message).join("\n");
    expect(report).toContain(workspace.displayName);
    expect(report).toContain("showing the registry list instead");
    expect(pi.userMessages).toHaveLength(0);
  });

  it("/workspace-new creates a durable named workspace", async () => {
    const { pi, ctx } = await startInPrimary();
    const before = fixture.registry.workspaces.list().length;

    await commandHandler(pi, "workspace-new")("alpha", ctx);

    const created = fixture.registry.workspaces
      .list()
      .find((workspace) => workspace.displayName.startsWith("alpha"));
    expect(created?.namingSource).toBe("manual");
    expect(fixture.registry.workspaces.list()).toHaveLength(before + 1);
    expect(ctx.notifications.some((notice) => notice.message.includes(created?.path ?? ""))).toBe(
      true,
    );
  });

  it("/workspace-new accepts an explicit base and rejects an unknown one", async () => {
    const { pi, ctx } = await startInPrimary();
    const before = fixture.registry.workspaces.list().length;

    await commandHandler(pi, "workspace-new")("--base does-not-exist", ctx);

    expect(fixture.registry.workspaces.list()).toHaveLength(before);
    expect(
      ctx.notifications.some(
        (notice) => notice.kind === "error" && notice.message.includes("base ref not found"),
      ),
    ).toBe(true);
  });

  it("/workspace-cleanup previews and protects a manual workspace", async () => {
    await createRootWorkspace(fixture.context());
    const { pi, ctx } = await startInPrimary();
    const before = fixture.registry.workspaces.list().length;

    await commandHandler(pi, "workspace-cleanup")("", ctx);

    const report = ctx.notifications.map((notice) => notice.message).join("\n");
    expect(report).toContain("no eligible workspaces in scope");
    expect(ctx.confirmCalls).toBe(0);
    expect(fixture.registry.workspaces.list()).toHaveLength(before);
    expect(fixture.registry.workspaces.list().every((w) => w.lifecycle !== "archived")).toBe(true);
  });

  it("commands explain the disabled switch instead of creating anything", async () => {
    const pi = createFakePi({ settings: { piWorkspaces: { enabled: false } } });
    installed = install(pi, { stateDir: fixture.stateDir });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await commandHandler(pi, "workspace-new")("alpha", ctx);

    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(ctx.notifications[0]?.message).toContain("disabled");
  });
});
