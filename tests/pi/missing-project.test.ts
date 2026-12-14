import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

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

async function startSession(): Promise<{ pi: FakePi; ctx: FakeContext }> {
  const pi = createFakePi({ settings: {} });
  installed = install(pi, { stateDir: fixture.stateDir });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { pi, ctx };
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
});
