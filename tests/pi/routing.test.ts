import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRootWorkspace } from "../../src/core/lifecycle/index.ts";
import { getLease } from "../../src/core/registry/index.ts";
import type { WorkspaceRecord } from "../../src/core/types.ts";
import { type InstalledExtension, install } from "../../src/pi/extension.ts";
import { createPromptSlot, type PromptSlot, routeFirstPrompt } from "../../src/pi/routing.ts";
import type { RuntimeState } from "../../src/pi/runtime.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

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

/** Pi's own directory name for one working directory (`--<cwd>--`). */
function projectGroup(path: string): string {
  return `--${path.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** Session file Pi reports for a session started in the primary checkout (default layout). */
function primarySessionFile(): string {
  return join(sessionRoot, projectGroup(fixture.repo), "2026-01-01T00-00-00-000Z_session-1.jsonl");
}

interface Started {
  extension: InstalledExtension;
  pi: FakePi;
  ctx: FakeContext;
}

/** Start a session exactly as Pi does, with the extension installed. */
async function startSession(
  settings: unknown = {},
  sessionFile: string | null = primarySessionFile(),
): Promise<Started> {
  const pi = createFakePi({ settings });
  installed = install(pi, { stateDir: fixture.stateDir });
  const ctx = createFakeContext({
    cwd: fixture.repo,
    recordedCwd: fixture.repo,
    host: pi,
    sessionFile,
  });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { extension: installed, pi, ctx };
}

function headerOf(file: string): { id: string; cwd: string; parentSession?: string } {
  const line = readFileSync(file, "utf8").split("\n")[0] ?? "{}";
  return JSON.parse(line) as { id: string; cwd: string; parentSession?: string };
}

function messagesOf(ctx: FakeContext): string {
  return ctx.notifications.map((notice) => notice.message).join("\n");
}

/** The primary session with one prompt held, as the `input` handler would leave it. */
async function readyToRoute(
  settings: unknown = {},
  sessionFile: string | null = primarySessionFile(),
): Promise<Started & { state: RuntimeState; slot: PromptSlot }> {
  const started = await startSession(settings, sessionFile);
  const state = started.extension.state();
  if (state === null) throw new Error("the extension did not bootstrap");
  const slot = createPromptSlot();
  slot.held = { text: "the held prompt", nonce: "nonce-1" };
  return { ...started, state, slot };
}

describe("first-prompt routing", () => {
  it("holds the first prompt, creates and provisions a workspace and delivers the prompt once", async () => {
    const { extension, pi, ctx } = await startSession();

    const outcome = await pi.submit("fix the failing test", ctx);
    await pi.settle();

    // Nothing ran in the primary checkout; the prompt ran once inside the workspace.
    expect(outcome.handled).toBe(true);
    expect(extension.state()?.binding.kind).toBe("managed");
    expect(pi.agentRuns).toHaveLength(1);
    expect(pi.agentRuns[0]?.cwd).not.toBe(fixture.repo);

    const workspaces = fixture.registry.workspaces.list();
    expect(workspaces).toHaveLength(1);
    const workspace = workspaces[0] as WorkspaceRecord;
    expect(workspace.kind).toBe("root");
    expect(workspace.provenance).toBe("automatic");
    expect(workspace.lifecycle).toBe("provisional");

    // Exactly one switch, to a session file whose header carries the workspace cwd.
    expect(ctx.switches).toHaveLength(1);
    const switched = ctx.switches[0];
    if (switched?.file === null || switched?.file === undefined) throw new Error("no session file");
    expect(dirname(switched.file)).toBe(join(sessionRoot, projectGroup(workspace.path)));
    const header = headerOf(switched.file);
    expect(header.cwd).toBe(workspace.path);
    expect(header.parentSession).toBe(primarySessionFile());
    expect(pi.agentRuns[0]).toEqual({ text: "fix the failing test", cwd: header.cwd });

    // The workspace holds the lease for the new session id, taken before the switch.
    const lease = getLease(workspace.id, { dbPath: registryDb() });
    expect(lease?.ownerSessionId).toBe(header.id);
    expect(lease?.ownerPid).toBe(process.pid);
    expect(extension.state()?.lease).toEqual({
      workspaceId: workspace.id,
      generation: lease?.generation,
    });
    expect(fixture.registry.associations.currentWorkspaceForSession(header.id)).toBe(workspace.id);

    // The prompt is submitted exactly once, and the startup notice is not repeated.
    expect(pi.userMessages.filter((entry) => entry.text === "fix the failing test")).toHaveLength(
      1,
    );
    expect(
      ctx.notifications.filter((notice) => notice.message.includes("primary checkout")),
    ).toHaveLength(1);
    const live = pi.live;
    expect(messagesOf(live)).not.toContain("primary checkout");
    expect(messagesOf(live)).not.toContain("already leased");
    expect(
      live.notifications.filter((notice) => notice.message.includes(workspace.displayName)),
    ).toHaveLength(1);
  });

  it("refuses a prompt typed while a route is still in flight", async () => {
    const { pi, ctx } = await startSession();

    const first = await pi.submit("first prompt", ctx);
    const second = await pi.submit("second prompt", ctx);

    expect(first.handled).toBe(true);
    expect(second.handled).toBe(true);
    expect(pi.agentRuns).toHaveLength(0);
    expect(messagesOf(ctx)).toContain("already being prepared");

    await pi.settle();

    expect(pi.agentRuns).toHaveLength(1);
    expect(pi.agentRuns[0]?.text).toBe("first prompt");
    expect(pi.userMessages.some((entry) => entry.text === "second prompt")).toBe(false);
  });

  it("does not hold input the extension injected or a streaming steer", async () => {
    const { pi, ctx } = await startSession();

    const injected = await pi.fire(
      "input",
      { type: "input", text: "from another extension", source: "extension" },
      ctx,
    );
    const steer = await pi.fire(
      "input",
      { type: "input", text: "steer", source: "interactive", streamingBehavior: "steer" },
      ctx,
    );

    expect(injected).toBeUndefined();
    expect(steer).toBeUndefined();
    expect(pi.userMessages).toHaveLength(0);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
  });

  it("never holds a slash command", async () => {
    const { pi, ctx } = await startSession();

    const outcome = await pi.submit("/workspace", ctx);

    expect(outcome.handled).toBe(true);
    expect(pi.userMessages).toHaveLength(0);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(ctx.switches).toHaveLength(0);
  });

  it("routes nothing in a session that already starts inside a managed workspace", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const pi = createFakePi({});
    installed = install(pi, { stateDir: fixture.stateDir });
    const ctx = createFakeContext({
      cwd: workspace.path,
      recordedCwd: workspace.path,
      host: pi,
      sessionFile: join(
        sessionRoot,
        projectGroup(workspace.path),
        "2026-01-01T00-00-00-000Z_s1.jsonl",
      ),
    });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const outcome = await pi.submit("work inside the workspace", ctx);

    expect(outcome.handled).toBe(false);
    expect(pi.agentRuns).toEqual([{ text: "work inside the workspace", cwd: workspace.path }]);
    expect(fixture.registry.workspaces.list()).toHaveLength(1);
    expect(ctx.switches).toHaveLength(0);
    expect(pi.userMessages).toHaveLength(0);
  });

  it("holds nothing when the extension is disabled", async () => {
    const { pi, ctx } = await startSession({ piWorkspaces: { enabled: false } });

    const outcome = await pi.submit("unmanaged prompt", ctx);

    expect(outcome.handled).toBe(false);
    expect(pi.agentRuns).toEqual([{ text: "unmanaged prompt", cwd: fixture.repo }]);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(pi.userMessages).toHaveLength(0);
  });
});

describe("first-prompt routing failures", () => {
  it("reports a failed workspace creation and never sends the prompt", async () => {
    const { pi, ctx, state, slot } = await readyToRoute({
      piWorkspaces: { naming: { baseRef: "no-such-base" } },
    });

    await routeFirstPrompt({ state, ctx, slot, nonce: "nonce-1" });

    expect(pi.agentRuns).toHaveLength(0);
    expect(ctx.switches).toHaveLength(0);
    expect(pi.userMessages).toHaveLength(0);
    expect(slot.held).toBeNull();
    expect(messagesOf(ctx)).toContain("base ref not found");
    expect(messagesOf(ctx)).toContain("NOT sent");
    expect(messagesOf(ctx)).toContain("primary checkout");
  });

  it("releases the lease and keeps the provisional workspace for cleanup when provisioning fails", async () => {
    // A node_modules tree without a matching lockfile makes symlink reuse refuse to provision.
    await mkdir(join(fixture.repo, "node_modules"));
    await writeFile(join(fixture.repo, "node_modules", "index.js"), "module.exports = 1;\n");
    const { pi, ctx, state, slot } = await readyToRoute({
      piWorkspaces: { provisioning: { nodeModules: "symlink" } },
    });

    await routeFirstPrompt({ state, ctx, slot, nonce: "nonce-1" });

    expect(pi.agentRuns).toHaveLength(0);
    expect(ctx.switches).toHaveLength(0);
    expect(slot.held).toBeNull();
    expect(messagesOf(ctx)).toContain("provisioning failed");
    expect(messagesOf(ctx)).toContain("NOT sent");
    const workspaces = fixture.registry.workspaces.list();
    expect(workspaces).toHaveLength(1);
    const workspace = workspaces[0] as WorkspaceRecord;
    expect(workspace.lifecycle).toBe("provisional");
    expect(getLease(workspace.id, { dbPath: registryDb() })).toBeNull();
  });

  it("releases the lease and lets the user resend when the writer lease is unavailable", async () => {
    const { pi, ctx, state, slot } = await readyToRoute();

    await routeFirstPrompt({
      state,
      ctx,
      slot,
      nonce: "nonce-1",
      steps: {
        acquireLease: () => {
          throw new Error("the lease store is unavailable");
        },
      },
    });

    const workspace = fixture.registry.workspaces.list()[0] as WorkspaceRecord;
    expect(pi.agentRuns).toHaveLength(0);
    expect(ctx.switches).toHaveLength(0);
    expect(slot.held).toBeNull();
    expect(getLease(workspace.id, { dbPath: registryDb() })).toBeNull();
    expect(messagesOf(ctx)).toContain("lease");
    expect(messagesOf(ctx)).toContain("NOT sent");

    // The next prompt routes again through the ordinary path.
    await pi.submit("the held prompt", ctx);
    await pi.settle();
    expect(pi.agentRuns).toHaveLength(1);
    expect(fixture.registry.workspaces.list()).toHaveLength(2);
  });

  it("releases the lease when the routed session file cannot be written", async () => {
    const { pi, ctx, state, slot } = await readyToRoute();

    await routeFirstPrompt({
      state,
      ctx,
      slot,
      nonce: "nonce-1",
      steps: {
        writeRoutedSessionFile: async () => {
          throw new Error("the session directory is not writable");
        },
      },
    });

    const workspace = fixture.registry.workspaces.list()[0] as WorkspaceRecord;
    expect(pi.agentRuns).toHaveLength(0);
    expect(ctx.switches).toHaveLength(0);
    expect(slot.held).toBeNull();
    expect(getLease(workspace.id, { dbPath: registryDb() })).toBeNull();
    expect(messagesOf(ctx)).toContain("session file");
    expect(messagesOf(ctx)).toContain("NOT sent");
  });

  it("refuses before creating anything when the Pi session directory is unknown", async () => {
    const { pi, ctx, state, slot } = await readyToRoute({}, null);

    await routeFirstPrompt({ state, ctx, slot, nonce: "nonce-1" });

    expect(pi.agentRuns).toHaveLength(0);
    expect(ctx.switches).toHaveLength(0);
    expect(slot.held).toBeNull();
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(messagesOf(ctx)).toContain("session directory");
    expect(messagesOf(ctx)).toContain("NOT sent");
  });

  it("releases the lease and lets the user resend when the switch is cancelled", async () => {
    const { pi, ctx } = await startSession();
    const cancelSwitch = (
      pi.on as unknown as (event: string, handler: () => unknown) => () => void
    )("session_before_switch", () => ({ cancel: true }));

    await pi.submit("cancel me", ctx);
    await pi.settle();
    cancelSwitch();

    const workspace = fixture.registry.workspaces.list()[0] as WorkspaceRecord;
    expect(pi.agentRuns).toHaveLength(0);
    expect(ctx.switches).toEqual([{ file: expect.any(String), cancelled: true }]);
    expect(getLease(workspace.id, { dbPath: registryDb() })).toBeNull();
    expect(messagesOf(ctx)).toContain("cancelled");
    expect(messagesOf(ctx)).toContain("NOT sent");

    await pi.submit("cancel me", ctx);
    await pi.settle();
    expect(pi.agentRuns).toHaveLength(1);
    expect(pi.agentRuns[0]?.text).toBe("cancel me");
  });

  it("never resends a prompt whose delivery is uncertain", async () => {
    const { pi, ctx } = await startSession();
    const failDelivery = pi.on("before_agent_start", () => {
      throw new Error("delivery broke");
    });

    await pi.submit("ambiguous prompt", ctx);
    await pi.settle();
    failDelivery();

    const workspace = fixture.registry.workspaces.list()[0] as WorkspaceRecord;
    expect(pi.userMessages.filter((entry) => entry.text === "ambiguous prompt")).toHaveLength(1);
    expect(pi.agentRuns).toHaveLength(0);
    expect(messagesOf(pi.live)).toContain("could not be confirmed");
    // The new session keeps its lease; the prompt is never replayed.
    expect(getLease(workspace.id, { dbPath: registryDb() })).not.toBeNull();

    const live = pi.live;
    await pi.submit("next task", live);
    expect(pi.userMessages.filter((entry) => entry.text === "ambiguous prompt")).toHaveLength(1);
    expect(pi.agentRuns.map((run) => run.text)).toEqual(["next task"]);
  });
});
