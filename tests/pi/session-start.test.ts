import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { acquireLease, getLease, processStartMarker } from "../../lib/registry/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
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

async function managedWorkspace(): Promise<WorkspaceRecord> {
  return createRootWorkspace(fixture.context());
}

interface Installed {
  extension: InstalledExtension;
  pi: FakePi;
}

function installWith(settings: unknown = {}): Installed {
  const pi = createFakePi({ settings });
  installed = install(pi, { stateDir: fixture.stateDir });
  return { extension: installed, pi };
}

describe("session_start classification", () => {
  it("binds a session that starts inside a managed workspace and takes the writer lease", async () => {
    const record = await managedWorkspace();
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: record.path, recordedCwd: record.path });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const state = extension.state();
    expect(state?.binding.kind).toBe("managed");
    expect(ctx.notifications.some((notice) => notice.message.includes("bound to workspace"))).toBe(
      true,
    );
    const lease = getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` });
    expect(lease?.ownerSessionId).toBe("session-1");
    expect(fixture.registry.associations.currentWorkspaceForSession("session-1")).toBe(record.id);
  });

  it("creates nothing and stays unbound in the protected primary checkout until the first prompt", async () => {
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(extension.state()?.binding.kind).toBe("primary");
    expect(extension.state()?.lease).toBeNull();
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    const notice = ctx.notifications.find((entry) => entry.message.includes("primary checkout"));
    expect(notice?.kind).toBe("warning");
    expect(notice?.message).toContain("pi-workspaces");
    // Opening Pi here is a normal start: the first prompt is what creates the workspace.
    expect(notice?.message).toContain("send your first prompt");
    expect(notice?.message).not.toContain("launcher");

    const blocked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-2", input: { path: "a.ts" } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("primary checkout");

    const read = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "call-3", input: { path: "a.ts" } },
      ctx,
    );
    expect(read).toBeUndefined();
  });

  it("reports the missing-workspace recovery notice and refuses to write", async () => {
    const record = await managedWorkspace();
    await rm(record.path, { recursive: true, force: true });
    expect(existsSync(record.path)).toBe(false);

    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: record.path });

    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);

    const state = extension.state();
    expect(state?.binding.kind).toBe("missing");
    const notice = ctx.notifications.find((entry) => entry.message.includes("is missing"));
    expect(notice?.kind).toBe("warning");
    expect(notice?.message).toContain("/workspace");
    expect(notice?.message).toContain("press V");

    const blocked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "call-1", input: {} },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(blocked?.block).toBe(true);
  });

  it("keeps one lease across reloads and records association history", async () => {
    const record = await managedWorkspace();
    const { pi } = installWith();
    const ctx = createFakeContext({ cwd: record.path, recordedCwd: record.path });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const first = getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` });
    await pi.fire("session_start", { type: "session_start", reason: "reload" }, ctx);
    const second = getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` });

    expect(second?.ownerSessionId).toBe(first?.ownerSessionId);
    expect(second?.generation).toBeGreaterThanOrEqual(first?.generation ?? 0);
    expect(fixture.registry.associations.listForSession("session-1")).toHaveLength(2);
  });

  it("is a complete no-op when the enabled switch is off", async () => {
    const { extension, pi } = installWith({ piWorkspaces: { enabled: false } });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(extension.state()).toBeNull();
    expect(ctx.notifications).toHaveLength(0);
    expect(fixture.registry.associations.listForSession("session-1")).toHaveLength(0);
    const write = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-1", input: {} },
      ctx,
    );
    expect(write).toBeUndefined();
  });

  it("degrades with a warning when the working directory is not a Git repository", async () => {
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: "/tmp", recordedCwd: "/tmp" });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(extension.state()?.binding.kind).toBe("unavailable");
    expect(ctx.notifications.some((notice) => /git repository/i.test(notice.message))).toBe(true);
  });

  it("takes over a lease this session and process already hold, without a conflict or a new generation", async () => {
    const record = await managedWorkspace();
    const { extension, pi } = installWith();
    const ctx = createFakeContext({
      cwd: record.path,
      recordedCwd: record.path,
      sessionId: "session-7",
    });
    // The router acquires the lease before switching, so the new session finds it already its own.
    const acquired = acquireLease(
      record.id,
      { sessionId: "session-7", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: `${fixture.stateDir}/registry.db` },
    );

    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);

    const lease = getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` });
    expect(lease?.generation).toBe(acquired.generation);
    expect(lease?.ownerSessionId).toBe("session-7");
    expect(extension.state()?.lease).toEqual({
      workspaceId: record.id,
      generation: acquired.generation,
    });
    expect(ctx.notifications.some((notice) => /already leased/.test(notice.message))).toBe(false);
  });

  it("releases the lease on session shutdown", async () => {
    const record = await managedWorkspace();
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: record.path, recordedCwd: record.path });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` })).not.toBeNull();

    await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);

    expect(getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` })).toBeNull();
    expect(extension.state()).toBeNull();
  });
});
