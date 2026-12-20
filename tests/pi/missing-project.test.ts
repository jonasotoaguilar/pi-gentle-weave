import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { type MergeCycleOutcome, maybeRunMergeCycle } from "../../lib/merge-cycle.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;
let startupCycle: Promise<unknown> | null = null;

beforeEach(async () => {
  fixture = await setupLifecycle();
  startupCycle = null;
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await fixture.cleanup();
});

async function startSession(): Promise<{ pi: FakePi; ctx: FakeContext }> {
  const pi = createFakePi({ settings: {} });
  installed = install(pi, {
    stateDir: fixture.stateDir,
    mergeCycle: (input) => {
      const cycle = maybeRunMergeCycle(input);
      startupCycle = cycle;
      return cycle;
    },
  });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  await settleStartupMergeCycle();
  return { pi, ctx };
}

/** Let the detached startup cycle finish before the test removes the project directory. */
async function settleStartupMergeCycle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await startupCycle;
  startupCycle = null;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function startWithCycle(mergeCycle: () => Promise<MergeCycleOutcome | null>): Promise<{
  pi: FakePi;
  ctx: FakeContext;
  extension: InstalledExtension;
  started: Promise<void>;
}> {
  let markStarted!: () => void;
  const started = new Promise<void>((done) => {
    markStarted = done;
  });
  const pi = createFakePi({ settings: {} });
  const extension = install(pi, {
    stateDir: fixture.stateDir,
    mergeCycle: async () => {
      markStarted();
      return await mergeCycle();
    },
  });
  installed = extension;
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { pi, ctx, extension, started };
}

describe("a project directory that disappears mid-session", () => {
  it("keeps the guards inactive and says so once instead of failing on the branch", async () => {
    const { pi, ctx } = await startSession();
    // The project was moved or renamed: its directory is simply gone.
    await rm(fixture.repo, { recursive: true, force: true });

    const write = (id: string) =>
      pi.fire(
        "tool_call",
        { type: "tool_call", toolName: "write", toolCallId: id, input: { path: "a.ts" } },
        ctx,
      );

    expect(await write("call-1")).toBeUndefined();
    expect(await write("call-2")).toBeUndefined();

    const warned = ctx.notifications.filter((notice) =>
      notice.message.includes("no longer exists"),
    );
    expect(warned).toHaveLength(1);
    expect(warned[0]?.message).toContain("guards stay inactive");
  });

  it("does not warn about adoption when there is no directory to scan", async () => {
    const { pi, ctx } = await startSession();
    await rm(fixture.repo, { recursive: true, force: true });

    await pi.fire("agent_settled", { type: "agent_settled" }, ctx);
    await pi.settle();

    expect(ctx.notifications.some((notice) => notice.message.includes("adoption scan"))).toBe(
      false,
    );
  });

  it("retires a workspace whose directory already disappeared at the startup merge cycle when its branch tip equals its recorded base and it carries no ODD association", async () => {
    // Absent-directory policy (verifier finding 4): the born-from-base tip==base skip is
    // scoped to ODD-associated workspaces, exactly like the present-worktree skip. A root
    // with no ODD association retires on the branch proof even though its kept branch tip
    // still equals its recorded base — the present-directory analogue already retires.
    const workspace = await createRootWorkspace(fixture.context());
    await rm(workspace.path, { recursive: true, force: true });

    const { ctx } = await startSession();

    expect(
      ctx.notifications.some((notice) => notice.message.includes("cleaned 1 merged worktree")),
    ).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
  });
});

describe("shutdown while the startup merge cycle is in flight", () => {
  it("resolves session_shutdown without waiting and ignores the late cycle outcome", async () => {
    const release = deferred<MergeCycleOutcome | null>();
    const { pi, ctx, started } = await startWithCycle(() => release.promise);
    await started;
    let closed = false;
    const shutdown = pi
      .fire("session_shutdown", { type: "session_shutdown", reason: "resume" }, ctx)
      .then(() => {
        closed = true;
      });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(true);
      release.resolve({ fetched: false, fastForwarded: false, removed: ["late-worktree"] });
      await shutdown;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ctx.notifications.some((notice) => notice.message.includes("cleaned"))).toBe(false);
    } finally {
      release.resolve(null);
      await shutdown;
    }
  });

  it("resolves extension close without waiting for the in-flight cycle", async () => {
    const release = deferred<MergeCycleOutcome | null>();
    const { started, extension } = await startWithCycle(() => release.promise);
    await started;
    let closed = false;
    const closing = extension.close().then(() => {
      closed = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(true);
      release.resolve(null);
      await closing;
    } finally {
      release.resolve(null);
      await closing;
    }
  });
});
