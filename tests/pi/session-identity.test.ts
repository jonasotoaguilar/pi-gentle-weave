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

async function startSession(sessionName?: string): Promise<{ pi: FakePi; ctx: FakeContext }> {
  const pi = createFakePi({ settings: {} });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  const ctx = createFakeContext({
    cwd: fixture.repo,
    recordedCwd: fixture.repo,
    ...(sessionName === undefined ? {} : { sessionName }),
  });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { pi, ctx };
}

async function writeOdd(pi: FakePi, ctx: FakeContext, odd: string, id: string): Promise<void> {
  await pi.fire(
    "tool_call",
    {
      type: "tool_call",
      toolName: "write",
      toolCallId: id,
      input: { path: `odd/tasks/${odd}.md`, content: "# Odd\n" },
    },
    ctx,
  );
}

describe("session identity from the ODD", () => {
  it("names an unnamed session from the ODD it starts working on, once", async () => {
    const { pi, ctx } = await startSession();

    await writeOdd(pi, ctx, "task-panel", "call-1");

    expect(pi.sessionNames).toEqual(["Task panel"]);
    // A second ODD never renames the session: the identity check settles after one attempt.
    await writeOdd(pi, ctx, "other-feature", "call-2");
    expect(pi.sessionNames).toEqual(["Task panel"]);
  });

  it("preserves the identity a session already has", async () => {
    const { pi, ctx } = await startSession("My own title");

    await writeOdd(pi, ctx, "task-panel", "call-1");

    expect(pi.sessionNames).toEqual([]);
  });
});
