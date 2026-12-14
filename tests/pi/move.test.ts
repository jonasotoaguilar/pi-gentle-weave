import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import type { PiCommandContext, PiNotice } from "../../lib/api.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { acquireLease, getLease, processStartMarker } from "../../lib/registry/index.ts";
import { performPendingMove } from "../../lib/routing.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import {
  createFakeContext,
  createFakePi,
  createStubAdapter,
  type FakeContext,
  type FakePi,
  runtimeState,
  testConfig,
  workspaceRecord,
} from "./fake.ts";

const SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;
let sessionRoot: string;
let savedSessionDirEnv: string | undefined;

beforeEach(async () => {
  fixture = await setupLifecycle();
  sessionRoot = join(fixture.root, "sessions");
  savedSessionDirEnv = process.env[SESSION_DIR_ENV];
  delete process.env[SESSION_DIR_ENV];
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  if (savedSessionDirEnv !== undefined) process.env[SESSION_DIR_ENV] = savedSessionDirEnv;
  await fixture.cleanup();
});

function registryDb(): string {
  return `${fixture.stateDir}/registry.db`;
}

function projectGroup(path: string): string {
  return `--${path.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function sessionFileFor(cwd: string, id = "session-1"): string {
  return join(sessionRoot, projectGroup(cwd), `2026-01-01T00-00-00-000Z_${id}.jsonl`);
}

async function writeParentSession(file: string, cwd: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "session-1",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd,
  });
  const entry = JSON.stringify({
    type: "message",
    id: "entry-1",
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content: "carried-history-marker", timestamp: 0 },
  });
  await writeFile(file, `${header}\n${entry}\n`);
}

interface Started {
  pi: FakePi;
  ctx: FakeContext;
  sessionFile: string;
}

async function startSession(cwd: string, sessionFile: string): Promise<Started> {
  const pi = createFakePi({ settings: {} });
  installed = install(pi, { stateDir: fixture.stateDir });
  const ctx = createFakeContext({ cwd, recordedCwd: cwd, host: pi, sessionFile });
  pi.live = ctx;
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { pi, ctx, sessionFile };
}

function headerOf(file: string): { id: string; cwd: string; parentSession?: string } {
  return JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? "{}") as {
    id: string;
    cwd: string;
    parentSession?: string;
  };
}

async function fireSettled(pi: FakePi, ctx: FakeContext): Promise<void> {
  await pi.fire("agent_settled", { type: "agent_settled" }, ctx);
  await pi.settle();
}

describe("pending move (I4, I5)", () => {
  it("gates other calls with terminate, then moves once on agent_settled with history, notices, and clears the gate", async () => {
    const sessionFile = sessionFileFor(fixture.repo);
    await writeParentSession(sessionFile, fixture.repo);
    const { pi, ctx } = await startSession(fixture.repo, sessionFile);
    const state = installed?.state();
    if (state === null || state === undefined) throw new Error("no state");
    expect(state.binding.kind).toBe("primary");

    const input: Record<string, unknown> = {
      path: "odd/tasks/move-odd.md",
      content: "# Move odd\n",
    };
    const originResult = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-1", input },
      ctx,
    );
    expect(originResult).toBeUndefined();
    const workspace = fixture.registry.workspaces.list()[0] as WorkspaceRecord;
    expect(state.pendingMove).toMatchObject({ workspaceId: workspace.id, toolCallId: "call-1" });
    await mkdir(dirname(input.path as string), { recursive: true });
    await writeFile(input.path as string, "# Move odd\n");

    const gated = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "call-2", input: { path: "x" } },
      ctx,
    )) as { block?: boolean; reason?: string; terminate?: boolean } | undefined;
    expect(gated).toMatchObject({ block: true, terminate: true });
    expect(gated?.reason).toContain(workspace.path);
    expect(gated?.reason).not.toContain("\n");

    await fireSettled(pi, ctx);
    await fireSettled(pi, ctx);

    expect(ctx.switches).toHaveLength(1);
    expect(ctx.switches[0]?.cancelled).toBe(false);
    const file = ctx.switches[0]?.file as string;
    const header = headerOf(file);
    expect(header.cwd).toBe(workspace.path);
    expect(header.parentSession).toBe(sessionFile);
    expect(readFileSync(file, "utf8")).toContain("carried-history-marker");

    const live = installed?.state();
    if (live === null || live === undefined) throw new Error("no live state");
    expect(live.binding.kind).toBe("managed");
    if (live.binding.kind === "managed") expect(live.binding.workspace.id).toBe(workspace.id);
    expect(live.pendingMove).toBeNull();
    expect(live.leases.get(workspace.id)).toBeDefined();
    expect(getLease(workspace.id, { dbPath: registryDb() })?.ownerSessionId).toBe(header.id);
    expect(fixture.registry.associations.currentWorkspaceForSession(header.id)).toBe(workspace.id);

    const movedNotices = pi.live.notifications.filter((n) => n.message.includes("moved to"));
    expect(movedNotices).toHaveLength(1);
    expect(movedNotices[0]?.kind).toBe("info");
    expect(movedNotices[0]?.message).toContain(
      `moved to ${workspace.displayName} (${workspace.path}) on branch ${workspace.branch ?? ""} for odd/tasks/move-odd.md`,
    );

    const messages = pi.sentMessages.filter((m) => m.customType === "pi-workspaces/moved");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.display).toBe(true);
    expect(messages[0]?.options).toEqual({ triggerTurn: false });
    expect(messages[0]?.content).toContain(workspace.path);
    expect(messages[0]?.content).toContain(workspace.branch ?? "");
    expect(messages[0]?.content).toContain("odd/tasks/move-odd.md");
    expect(messages[0]?.content).toContain("stale");

    const after = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "call-3", input: { path: "x" } },
      pi.live,
    );
    expect(after).toBeUndefined();
  });

  it("a cancelled switch keeps the old binding, clears the pending move, and notifies with the cause", async () => {
    const sessionFile = sessionFileFor(fixture.repo);
    await writeParentSession(sessionFile, fixture.repo);
    const { pi, ctx } = await startSession(fixture.repo, sessionFile);
    const state = installed?.state();
    if (!state) throw new Error("no state");
    const input: Record<string, unknown> = { path: "odd/tasks/move-odd.md", content: "# x\n" };
    await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-1", input },
      ctx,
    );
    const workspace = fixture.registry.workspaces.list()[0] as WorkspaceRecord;
    await mkdir(dirname(input.path as string), { recursive: true });
    await writeFile(input.path as string, "# x\n");

    ctx.answers.switchCancelled = true;
    await fireSettled(pi, ctx);
    await fireSettled(pi, ctx);

    expect(ctx.switches).toHaveLength(1);
    expect(ctx.switches[0]?.cancelled).toBe(true);
    expect(state.pendingMove).toBeNull();
    expect(state.binding.kind).toBe("primary");
    expect(pi.sentMessages).toHaveLength(0);
    const notices = ctx.notifications.filter((n) => n.kind === "error");
    expect(notices.some((n) => n.message.toLowerCase().includes("cancelled"))).toBe(true);
    expect(getLease(workspace.id, { dbPath: registryDb() })).toBeNull();
  });

  it("an unmanaged session never moves but clears the pending move", async () => {
    const sub = join(fixture.repo, "sub");
    await mkdir(sub, { recursive: true });
    const sessionFile = sessionFileFor(sub);
    await writeParentSession(sessionFile, sub);
    const { pi, ctx } = await startSession(sub, sessionFile);
    const state = installed?.state();
    if (!state) throw new Error("no state");
    expect(state.binding.kind).toBe("unmanaged");
    const workspace = await createRootWorkspace(fixture.context());
    state.pendingMove = {
      workspaceId: workspace.id,
      oddPath: "odd/tasks/x.md",
      kind: "enter",
      toolCallId: "t-1",
      at: 1,
    };

    await fireSettled(pi, ctx);

    expect(state.pendingMove).toBeNull();
    expect(state.binding.kind).toBe("unmanaged");
    expect(ctx.switches).toHaveLength(0);
    expect(pi.sentMessages).toHaveLength(0);
  });

  it("a move to the current home clears the pending move and says nothing", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const sessionFile = sessionFileFor(workspace.path);
    await writeParentSession(sessionFile, workspace.path);
    const { pi, ctx } = await startSession(workspace.path, sessionFile);
    const state = installed?.state();
    if (!state) throw new Error("no state");
    state.pendingMove = {
      workspaceId: workspace.id,
      oddPath: "odd/tasks/x.md",
      kind: "resume",
      toolCallId: "t-1",
      at: 1,
    };
    const before = pi.live.notifications.length;

    await fireSettled(pi, ctx);

    expect(state.pendingMove).toBeNull();
    expect(ctx.switches).toHaveLength(0);
    expect(pi.sentMessages).toHaveLength(0);
    expect(
      pi.live.notifications.slice(before).filter((n) => n.message.includes("moved to")),
    ).toHaveLength(0);
  });

  it("inside withSession it rebinds a still-live state: target lease held, previous home lease released", async () => {
    const home = await createRootWorkspace(fixture.context());
    const target = await createRootWorkspace(fixture.context());
    const sessionFile = sessionFileFor(home.path);
    await writeParentSession(sessionFile, home.path);
    const { ctx } = await startSession(home.path, sessionFile);
    const state = installed?.state();
    if (!state) throw new Error("no state");
    expect(state.binding.kind).toBe("managed");
    expect(state.leases.has(home.id)).toBe(true);
    state.pendingMove = {
      workspaceId: target.id,
      oddPath: "odd/tasks/t.md",
      kind: "resume",
      toolCallId: "t-1",
      at: 1,
    };

    const notices: PiNotice[] = [];
    const sent: Array<{
      customType: string;
      content: string;
      display: boolean;
      options?: { triggerTurn?: boolean } | undefined;
    }> = [];
    let switchedFile = "";
    let withSessionRuns = 0;
    const stub = {
      cwd: home.path,
      hasUI: true,
      ui: {
        notify: (message: string, kind?: PiNotice["kind"]) =>
          notices.push({ message, kind: kind ?? "info" }),
        confirm: async () => true,
        select: async () => undefined,
        input: async () => undefined,
      },
      sessionManager: {
        getSessionId: () => state.sessionId,
        getCwd: () => home.path,
        getSessionFile: () => sessionFile,
        getSessionName: () => null,
      },
      async switchSession(file: string, opts?: { withSession?: (c: unknown) => Promise<void> }) {
        switchedFile = file;
        const replaced = {
          cwd: target.path,
          hasUI: true,
          ui: stub.ui,
          sessionManager: {
            getSessionId: () => state.sessionId,
            getCwd: () => target.path,
            getSessionFile: () => file,
            getSessionName: () => null,
          },
          sendUserMessage: async () => undefined,
          sendMessage: (
            message: { customType: string; content: string; display: boolean },
            options?: { triggerTurn?: boolean } | undefined,
          ) => {
            sent.push({ ...message, options });
          },
        };
        withSessionRuns += 1;
        await opts?.withSession?.(replaced);
        return { cancelled: false };
      },
      newSession: async () => ({ cancelled: false }),
    } as unknown as PiCommandContext;

    const outcome = await performPendingMove({ state, ctx: stub });

    expect(outcome.ok).toBe(true);
    expect(outcome.moved).toBe(true);
    expect(withSessionRuns).toBe(1);
    expect(headerOf(switchedFile).cwd).toBe(target.path);
    expect(readFileSync(switchedFile, "utf8")).toContain("carried-history-marker");
    expect(state.binding.kind).toBe("managed");
    if (state.binding.kind === "managed") expect(state.binding.workspace.id).toBe(target.id);
    expect(state.pendingMove).toBeNull();
    expect(state.leases.has(home.id)).toBe(false);
    expect(state.leases.has(target.id)).toBe(true);
    expect(getLease(home.id, { dbPath: registryDb() })).toBeNull();
    expect(getLease(target.id, { dbPath: registryDb() })?.generation).toBe(
      state.leases.get(target.id),
    );
    const moved = notices.filter((n) => n.message.includes("moved to"));
    expect(moved).toHaveLength(1);
    expect(moved[0]?.kind).toBe("info");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.customType).toBe("pi-workspaces/moved");
    expect(sent[0]?.options).toEqual({ triggerTurn: false });
    expect(ctx.switches).toHaveLength(0);
  });

  it("accepts a target lease the replacement session already took, even when the state it reads is the old one", async () => {
    // Real Pi builds a new runtime for the switched session: its session_start bootstraps first and
    // takes the target lease as the NEW session id. The callback then still sees the old state, and
    // asking for the same lease again with the old id used to fail against the session just born.
    const home = await createRootWorkspace(fixture.context());
    const target = await createRootWorkspace(fixture.context());
    const sessionFile = sessionFileFor(home.path);
    await writeParentSession(sessionFile, home.path);
    await startSession(home.path, sessionFile);
    const state = installed?.state();
    if (!state) throw new Error("no state");
    state.pendingMove = {
      workspaceId: target.id,
      oddPath: "odd/tasks/t.md",
      kind: "created",
      toolCallId: "t-1",
      at: 1,
    };

    const notices: PiNotice[] = [];
    const ui = {
      notify: (message: string, kind?: PiNotice["kind"]) =>
        notices.push({ message, kind: kind ?? "info" }),
      confirm: async () => true,
      select: async () => undefined,
      input: async () => undefined,
    };
    const stub = {
      cwd: home.path,
      hasUI: true,
      ui,
      sessionManager: {
        getSessionId: () => state.sessionId,
        getCwd: () => home.path,
        getSessionFile: () => sessionFile,
        getSessionName: () => null,
      },
      async switchSession(file: string, opts?: { withSession?: (c: unknown) => Promise<void> }) {
        // The replacement runtime's own bootstrap, under the routed session's id, same process.
        acquireLease(
          target.id,
          {
            sessionId: headerOf(file).id,
            pid: process.pid,
            startMarker: processStartMarker(process.pid),
          },
          { dbPath: registryDb() },
        );
        await opts?.withSession?.({
          cwd: target.path,
          hasUI: true,
          ui,
          sessionManager: {
            getSessionId: () => headerOf(file).id,
            getCwd: () => target.path,
            getSessionFile: () => file,
            getSessionName: () => null,
          },
          sendUserMessage: async () => undefined,
          sendMessage: () => undefined,
        });
        return { cancelled: false };
      },
      newSession: async () => ({ cancelled: false }),
    } as unknown as PiCommandContext;

    const outcome = await performPendingMove({ state, ctx: stub });

    expect(notices.filter((n) => n.kind === "error")).toEqual([]);
    expect(outcome).toEqual({ ok: true, moved: true, message: "" });
    expect(notices.filter((n) => n.message.includes("moved to"))).toHaveLength(1);
  });

  it("missing binding and disabled config clear the pending move without switching", async () => {
    let switches = 0;
    const stub = {
      switchSession: async () => {
        switches += 1;
        return { cancelled: false };
      },
    } as unknown as PiCommandContext;

    const missingState = runtimeState({
      adapter: createStubAdapter(),
      binding: {
        kind: "missing",
        workspace: workspaceRecord(),
        path: "/tmp/gone",
        reasons: ["missing"],
      },
      registry: fixture.registry,
    });
    missingState.pendingMove = {
      workspaceId: "ws-1",
      oddPath: null,
      kind: "enter",
      toolCallId: "t",
      at: 1,
    };
    const missingOutcome = await performPendingMove({ state: missingState, ctx: stub });
    expect(missingOutcome.moved).toBe(false);
    expect(missingState.pendingMove).toBeNull();

    const disabledState = runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "primary", primaryPath: "/tmp/repo" },
      registry: fixture.registry,
      config: testConfig({ enabled: false }),
    });
    disabledState.pendingMove = {
      workspaceId: "ws-1",
      oddPath: null,
      kind: "enter",
      toolCallId: "t",
      at: 1,
    };
    const disabledOutcome = await performPendingMove({ state: disabledState, ctx: stub });
    expect(disabledOutcome.moved).toBe(false);
    expect(disabledState.pendingMove).toBeNull();
    expect(switches).toBe(0);
  });
});
