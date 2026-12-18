import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { git } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi } from "./fake.ts";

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

describe("branch detector drives primary-checkout protection", () => {
  it("turns edit and bash write protection off on another branch and back on when main returns", async () => {
    writeFileSync(join(fixture.repo, "tracked.ts"), "export const tracked = 1;\n");
    await git(fixture.repo, ["add", "tracked.ts"]);
    await git(fixture.repo, ["commit", "-q", "-m", "tracked"]);

    const pi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const edit = async (id: string) =>
      (await pi.fire(
        "tool_call",
        {
          type: "tool_call",
          toolName: "edit",
          toolCallId: id,
          input: { path: "tracked.ts", edits: [] },
        },
        ctx,
      )) as { block?: boolean; reason?: string } | undefined;
    const bash = async (id: string, command: string) =>
      (await pi.fire(
        "tool_call",
        { type: "tool_call", toolName: "bash", toolCallId: id, input: { command } },
        ctx,
      )) as { block?: boolean; reason?: string } | undefined;

    expect((await edit("edit-main"))?.block).toBe(true);
    expect((await bash("bash-main", "echo x > tracked.ts"))?.block).toBe(true);
    expect(await bash("bash-read", "git status && cat tracked.ts")).toBeUndefined();

    // Branch switches made outside Pi are seen on the next tool call.
    await git(fixture.repo, ["checkout", "-q", "-b", "fix/feature"]);
    expect(await edit("edit-feature")).toBeUndefined();
    expect(await bash("bash-feature", "echo x > tracked.ts")).toBeUndefined();

    await git(fixture.repo, ["checkout", "-q", "main"]);
    expect((await edit("edit-back"))?.block).toBe(true);
    expect((await bash("bash-back", "echo x > tracked.ts"))?.block).toBe(true);
  });

  it.each([
    ["malformed", "could not be read"],
    ["unborn", "could not be read"],
    ["alias", "has 'main' checked out"],
  ])("keeps primary writes blocked with %s HEAD", async (kind, message) => {
    writeFileSync(join(fixture.repo, "tracked.ts"), "export const tracked = 1;\n");
    await git(fixture.repo, ["add", "tracked.ts"]);
    await git(fixture.repo, ["commit", "-q", "-m", "tracked"]);

    const pi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    if (kind === "malformed") {
      writeFileSync(join(fixture.repo, ".git", "HEAD"), "ref: refs/heads/bad branch\n");
    } else if (kind === "unborn") {
      await git(fixture.repo, ["switch", "--orphan", "unborn-probe"]);
    } else {
      await git(fixture.repo, ["symbolic-ref", "refs/heads/probe-alias", "refs/heads/main"]);
      await git(fixture.repo, ["symbolic-ref", "HEAD", "refs/heads/probe-alias"]);
    }

    const bash = (command: string, toolCallId: string) =>
      pi.fire(
        "tool_call",
        { type: "tool_call", toolName: "bash", toolCallId, input: { command } },
        ctx,
      );
    expect(await bash("printf probe > probe.txt", "write")).toMatchObject({
      block: true,
      reason: expect.stringContaining(message),
    });
    expect(await bash("git status -sb", "read")).toBeUndefined();
  });

  it("keeps failing closed on detached HEAD for detected writes while reads pass", async () => {
    writeFileSync(join(fixture.repo, "tracked.ts"), "export const tracked = 1;\n");
    await git(fixture.repo, ["add", "tracked.ts"]);
    await git(fixture.repo, ["commit", "-q", "-m", "tracked"]);
    await git(fixture.repo, ["checkout", "--detach", "-q"]);

    const pi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const edit = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "edit",
        toolCallId: "edit-detached",
        input: { path: "tracked.ts", edits: [] },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(edit?.block).toBe(true);
    expect(edit?.reason).toContain("could not be read");

    const write = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "bash-detached",
        input: { command: "echo x > tracked.ts" },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(write?.block).toBe(true);
    expect(write?.reason).toContain("could not be read");

    const read = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "bash-read",
        input: { command: "git status" },
      },
      ctx,
    );
    expect(read).toBeUndefined();
  });
});
