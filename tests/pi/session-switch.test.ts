import { chmodSync, existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import {
  archiveWorkspace,
  createRootWorkspace,
  removeWorkspace,
} from "../../lib/lifecycle/index.ts";
import { acquireLease, getLease, processStartMarker } from "../../lib/registry/index.ts";
import { resumeConversation, startConversationInWorkspace } from "../../lib/routing.ts";
import type { RuntimeState } from "../../lib/runtime.ts";
import {
  createManagerActions,
  type ManagerComponent,
  type ManagerComponentFactory,
} from "../../lib/tui/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";
import { plainTheme } from "./tui/helpers.ts";

const SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";

let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;
let sessionRoot: string;
let savedSessionDirEnv: string | undefined;
let target: WorkspaceRecord;
let origin: WorkspaceRecord;

beforeEach(async () => {
  fixture = await setupLifecycle();
  sessionRoot = join(fixture.root, "sessions");
  await mkdir(sessionRoot, { recursive: true });
  savedSessionDirEnv = process.env[SESSION_DIR_ENV];
  process.env[SESSION_DIR_ENV] = sessionRoot;
  origin = await createRootWorkspace({ ...fixture.context(), name: "origin-work" });
  target = await createRootWorkspace({ ...fixture.context(), name: "target-work" });
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  if (savedSessionDirEnv === undefined) delete process.env[SESSION_DIR_ENV];
  else process.env[SESSION_DIR_ENV] = savedSessionDirEnv;
  await fixture.cleanup();
});

/** A conversation recorded in `target`, so the panel's Enter-Enter resumes instead of nothing. */
async function seedTargetConversation(): Promise<string> {
  const file = join(sessionRoot, "target.jsonl");
  await writeFile(
    file,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "session-target",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: target.path,
    })}
`,
  );
  fixture.registry.sessions.upsert({
    id: "session-target",
    repositoryId: target.repositoryId,
    file,
    name: "target conversation",
    meaningful: true,
  });
  fixture.registry.associations.append({
    sessionId: "session-target",
    workspaceId: target.id,
    cwd: target.path,
  });
  return file;
}

interface Started {
  extension: InstalledExtension;
  pi: FakePi;
  ctx: FakeContext;
  state: RuntimeState;
}

async function startSession(cwd: string = origin.path): Promise<Started> {
  const pi = createFakePi({ settings: {} });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  const ctx = createFakeContext({
    cwd,
    recordedCwd: cwd,
    host: pi,
    sessionFile: join(sessionRoot, "parent-session.jsonl"),
  });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  const state = installed.state();
  if (state === null) throw new Error("the extension did not bootstrap");
  return { extension: installed, pi, ctx, state };
}

/** A session whose first user turn has happened, so its workspace carries recent activity. */
async function startPanelSession(cwd: string = origin.path): Promise<Started> {
  const started = await startSession(cwd);
  await started.pi.fire(
    "before_agent_start",
    { type: "before_agent_start", messageType: "user", systemPrompt: "" },
    started.ctx,
  );
  return started;
}

describe("starting a conversation in a managed workspace", () => {
  it("takes the target lease, writes the routed file and switches without recording an unstarted session", async () => {
    const { pi, ctx, state } = await startSession();

    const outcome = await startConversationInWorkspace({
      state,
      ctx,
      workspaceId: target.id,
    });

    expect(outcome.ok, outcome.message).toBe(true);
    const switched = ctx.switches.at(-1);
    const file = switched?.file ?? "";
    expect(file).not.toBe(join(sessionRoot, "parent-session.jsonl"));
    expect(existsSync(file)).toBe(true);

    const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? "{}") as {
      id: string;
      cwd: string;
      parentSession?: string;
    };
    expect(header.cwd).toBe(target.path);
    expect(header.parentSession).toBe(join(sessionRoot, "parent-session.jsonl"));
    expect(getLease(target.id, { dbPath: fixture.registry.dbPath })?.ownerSessionId).toBe(
      header.id,
    );
    // The routed file is header-only until the first user turn: no session or association yet.
    expect(fixture.registry.sessions.get(header.id)).toBeNull();
    expect(fixture.registry.associations.currentWorkspaceForSession(header.id)).toBeNull();

    // The first user turn records the conversation under the target workspace with real activity.
    const at = new Date(Date.now() + 60_000).toISOString();
    await writeFile(
      file,
      `${readFileSync(file, "utf8")}${JSON.stringify({
        type: "message",
        id: "turn-1",
        parentId: null,
        timestamp: at,
        message: { role: "user", content: "hello there", timestamp: Date.parse(at) },
      })}\n`,
    );
    await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      pi.live,
    );
    const session = fixture.registry.sessions.get(header.id);
    expect(session?.file).toBe(file);
    expect(session?.lastActivityAt).toBe(Date.parse(at));
    expect(fixture.registry.associations.currentWorkspaceForSession(header.id)).toBe(target.id);
    expect(fixture.registry.workspaces.get(target.id)?.lastActivityAt).toBe(Date.parse(at));
  });

  it("refuses an unknown workspace and an archived one, switching nothing", async () => {
    const { ctx, state } = await startSession();

    const unknown = await startConversationInWorkspace({
      state,
      ctx,
      workspaceId: "no-such-workspace",
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.message).toContain("unknown");

    const archived = await archiveWorkspace({
      registry: fixture.registry,
      config: state.config,
      lockDir: fixture.stateDir,
      workspaceId: target.id,
      reason: "test",
    });
    expect(archived.lifecycle).toBe("archived");
    const refused = await startConversationInWorkspace({
      state,
      ctx,
      workspaceId: target.id,
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("restore it");
    expect(ctx.switches).toEqual([]);
  });

  it("refuses to start a conversation in a closed workspace until it is restored", async () => {
    const { ctx, state } = await startSession();
    await removeWorkspace({
      registry: fixture.registry,
      config: state.config,
      lockDir: fixture.stateDir,
      workspaceId: target.id,
    });
    expect(fixture.registry.workspaces.get(target.id)?.closed).toBe(true);

    const refused = await startConversationInWorkspace({
      state,
      ctx,
      workspaceId: target.id,
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("restore it");
    expect(ctx.switches).toEqual([]);
  });

  it("releases the target lease when the switch is cancelled", async () => {
    const { ctx, state } = await startSession();
    ctx.answers.switchCancelled = true;

    const outcome = await startConversationInWorkspace({ state, ctx, workspaceId: target.id });

    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain("cancelled");
    expect(getLease(target.id, { dbPath: fixture.registry.dbPath })).toBeNull();
  });
});

describe("resuming a conversation from the panel", () => {
  it("switches to the recorded session file, and reports a cancelled switch", async () => {
    const { ctx } = await startSession();
    const file = join(sessionRoot, "recorded.jsonl");
    await writeFile(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: "session-old", timestamp: "2026-01-01T00:00:00.000Z", cwd: target.path })}\n`,
    );

    const resumed = await resumeConversation({ ctx, sessionFile: file, label: "old work" });
    expect(resumed.ok).toBe(true);
    expect(ctx.switches.at(-1)?.file).toBe(file);

    ctx.answers.switchCancelled = true;
    const cancelled = await resumeConversation({ ctx, sessionFile: file, label: "old work" });
    expect(cancelled.ok).toBe(false);
    expect(cancelled.message).toContain("cancelled");
  });
});

describe("the switch and the writer lease", () => {
  function routedIdOf(file: string): string {
    return (JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? "{}") as { id: string }).id;
  }

  it("does not record an unstarted session before asking Pi to switch", async () => {
    const { ctx, state } = await startSession();
    let routedId: string | null = null;
    ctx.switchSession = async (file) => {
      routedId = routedIdOf(file);
      // The routed file is header-only until the first user turn: it is not a session yet.
      expect(fixture.registry.sessions.get(routedId)).toBeNull();
      expect(fixture.registry.associations.currentWorkspaceForSession(routedId)).toBeNull();
      return { cancelled: true };
    };

    const result = await startConversationInWorkspace({ state, ctx, workspaceId: target.id });

    expect(routedId).not.toBeNull();
    expect(result.ok).toBe(false);
    expect(result.message).toContain("cancelled");
  });

  it("refuses to start a conversation in a workspace leased by another live session", async () => {
    const { ctx, state } = await startSession();
    acquireLease(
      target.id,
      {
        sessionId: "other-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: fixture.registry.dbPath },
    );

    const result = await startConversationInWorkspace({ state, ctx, workspaceId: target.id });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("is held by session other-session");
    expect(result.message).toContain("Nothing was switched.");
    expect(ctx.switches).toEqual([]);
  });

  it("reports the missing writer lease when a contender takes it during the switch", async () => {
    const { ctx, state } = await startSession();
    const realSwitch = ctx.switchSession.bind(ctx);
    ctx.switchSession = async (file, options) => {
      acquireLease(
        target.id,
        {
          sessionId: "contender",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath: fixture.registry.dbPath },
      );
      return realSwitch(file, options);
    };

    const result = await startConversationInWorkspace({ state, ctx, workspaceId: target.id });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("writes are blocked");
    expect(getLease(target.id, { dbPath: fixture.registry.dbPath })?.ownerSessionId).toBe(
      "contender",
    );
  });

  it("keeps the surviving session's lease when the switch throws before shutdown", async () => {
    const { ctx, state } = await startSession(target.path);
    expect(state.binding.kind).toBe("managed");
    const dbPath = fixture.registry.dbPath;
    const before = getLease(target.id, { dbPath });
    expect(before?.ownerSessionId).toBe(state.sessionId);
    ctx.switchSession = async () => {
      throw new Error("switch rejected before startup");
    };

    const result = await startConversationInWorkspace({ state, ctx, workspaceId: target.id });

    expect(result.ok).toBe(false);
    const after = getLease(target.id, { dbPath });
    expect(after?.ownerSessionId).toBe(state.sessionId);
    expect(after?.generation).toBe(before?.generation);
    expect(state.leases.get(target.id)).toBe(after?.generation);
  });

  it("leaves no routed file, session row, association or lease when the switch is cancelled", async () => {
    const { ctx, state } = await startSession();
    ctx.answers.switchCancelled = true;

    const result = await startConversationInWorkspace({ state, ctx, workspaceId: target.id });

    expect(result.ok).toBe(false);
    const cancelledFile = ctx.switches.at(-1)?.file ?? "";
    expect(cancelledFile).not.toBe("");
    expect(existsSync(cancelledFile)).toBe(false);
    expect(fixture.registry.sessions.list().some((row) => row.file === cancelledFile)).toBe(false);
    expect(fixture.registry.associations.listForWorkspace(target.id)).toEqual([]);
    expect(getLease(target.id, { dbPath: fixture.registry.dbPath })).toBeNull();
  });

  it("says the abandoned conversation could not be cleaned up instead of claiming it did", async () => {
    const { ctx, state } = await startSession();
    let directory = "";
    ctx.switchSession = async () => {
      // The routed file lives in its own directory; without write permission the unlink fails.
      directory = join(sessionRoot, "target-work");
      chmodSync(dirname(directory), 0o500);
      return { cancelled: true };
    };

    try {
      const result = await startConversationInWorkspace({ state, ctx, workspaceId: target.id });
      expect(result.ok).toBe(false);
      expect(result.message).toContain("could not be cleaned up");
    } finally {
      chmodSync(dirname(directory), 0o700);
    }
  });

  it("refuses to resume a conversation whose session file is gone", async () => {
    const { ctx } = await startSession();
    let asked = 0;
    ctx.switchSession = async () => {
      asked++;
      return { cancelled: false };
    };

    const result = await resumeConversation({
      ctx,
      sessionFile: join(sessionRoot, "deleted.jsonl"),
      label: "deleted conversation",
    });

    expect(result.ok).toBe(false);
    expect(result.message).toContain("is gone, so nothing was switched");
    expect(asked).toBe(0);
  });

  it("reports a failed switch without throwing when Pi already replaced the context", async () => {
    const { pi, ctx } = await startPanelSession();
    ctx.answers.switchCancelled = true;
    const shown: string[] = [];
    ctx.ui.notify = (message, kind) => {
      if (kind === "error") throw new Error("the context is stale");
      shown.push(message);
    };
    await seedTargetConversation();
    typeIntoPanel(ctx, ["\u001b[B", "\t", "\r"]);

    await expect(pi.submit("/workspace", ctx)).resolves.toEqual({ handled: true });
    expect(ctx.switches.at(-1)?.cancelled).toBe(true);
  });
});

describe("panel actions hand the switch to the command", () => {
  it("resumeSession only records the request while the overlay is open", async () => {
    const { state } = await startSession();
    const requests: string[] = [];
    const actions = createManagerActions(state, {
      resume: (file, label) => {
        requests.push(`resume:${file}:${label}`);
      },
      startConversation: (workspaceId, displayName) => {
        requests.push(`new:${workspaceId}:${displayName}`);
      },
    });
    const session = fixture.registry.sessions.upsert({
      id: "session-old",
      repositoryId: target.repositoryId,
      file: join(sessionRoot, "old.jsonl"),
      name: "old work",
      meaningful: true,
    });

    const resumed = await actions.resumeSession(session.id);

    expect(resumed.ok, resumed.message).toBe(true);
    expect(requests).toEqual([`resume:${join(sessionRoot, "old.jsonl")}:old work`]);
  });
});

/**
 * `/workspace` end to end: the real component, real keys, the real registry and a real git repo.
 * Only the terminal is replaced, by a `ctx.ui.custom` that types the keys and waits for the panel.
 */
function typeIntoPanel(ctx: FakeContext, keys: readonly string[]): void {
  (ctx.ui as unknown as { custom: unknown }).custom = async (factory: ManagerComponentFactory) => {
    const panel = (await factory(
      { requestRender: () => {}, terminal: { rows: 40, columns: 120 } },
      plainTheme(),
      { matches: () => false },
      () => {},
    )) as ManagerComponent;
    for (const key of keys) panel.handleInput(key);
    await panel.settled();
    return undefined;
  };
}

describe("/workspace end to end", () => {
  it("does not read the replaced command context after a late switch throw", async () => {
    const { pi, ctx } = await startPanelSession();
    const realSwitch = ctx.switchSession.bind(ctx);
    let staleReads = 0;
    ctx.switchSession = async (file, options) => {
      await realSwitch(file, options);
      // Pi has replaced the session by now: reading the old context is exactly what must not happen.
      Object.defineProperty(ctx, "ui", {
        get() {
          staleReads++;
          throw new Error("the command context is stale");
        },
      });
      throw new Error("late switch failure");
    };
    await seedTargetConversation();
    typeIntoPanel(ctx, ["\u001b[B", "\t", "\r"]);

    await expect(pi.submit("/workspace", ctx)).resolves.toEqual({ handled: true });

    expect(staleReads).toBe(0);
    expect(pi.live.cwd).toBe(target.path);
    expect(existsSync(pi.live.sessionManager.getSessionFile() ?? "")).toBe(true);
    expect(getLease(target.id, { dbPath: fixture.registry.dbPath })?.ownerSessionId).toBe(
      pi.live.sessionManager.getSessionId(),
    );
  });

  it("Enter on a workspace without conversations starts one there and switches", async () => {
    const { pi, ctx } = await startPanelSession();
    await seedTargetConversation();
    typeIntoPanel(ctx, ["\u001b[B", "\t", "\r"]);

    await pi.submit("/workspace", ctx);

    const switched = ctx.switches.at(-1);
    expect(switched?.cancelled).toBe(false);
    expect(pi.live.cwd).toBe(target.path);
  });

  it("names the competing writer in the replacement UI after the old context is stale", async () => {
    const { pi, ctx } = await startPanelSession();
    const dbPath = fixture.registry.dbPath;
    let staleNotifyCalls = 0;
    const realSwitch = ctx.switchSession.bind(ctx);
    ctx.switchSession = async (file, options) => {
      acquireLease(
        target.id,
        {
          sessionId: "contender",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath },
      );
      const outcome = await realSwitch(file, options);
      // By now the captured context is the stale one, exactly as Pi leaves it.
      ctx.ui.notify = () => {
        staleNotifyCalls++;
        throw new Error("the context is stale");
      };
      return outcome;
    };
    await seedTargetConversation();
    typeIntoPanel(ctx, ["\u001b[B", "\t", "\r"]);

    await expect(pi.submit("/workspace", ctx)).resolves.toEqual({ handled: true });

    // The command must not reach for the context Pi replaced, not even inside a catch.
    expect(staleNotifyCalls).toBe(0);
    // One error, not two: the holder is named by the replacement bootstrap conflict, and the
    // command adds no second wording for the same fact.
    expect(
      pi.live.notifications.filter(
        ({ kind, message }) => kind === "error" && /writes are blocked/i.test(message),
      ),
    ).toEqual([
      {
        kind: "error",
        message: `pi-workspaces: target-work is held by session contender (pid ${process.pid}), so writes are blocked there. Take the workspace over from /workspace before writing, or write an ODD under odd/tasks/ to get a separate workspace.`,
      },
    ]);
    const file = pi.live.sessionManager.getSessionFile();
    expect(existsSync(file ?? "")).toBe(true);
    expect(fixture.registry.sessions.list().some((row) => row.file === file)).toBe(true);
  });
});
