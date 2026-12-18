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

describe("primary-checkout guard and gitignored paths", () => {
  it("allows writes to gitignored files on the principal branch and keeps versioned targets blocked", async () => {
    writeFileSync(join(fixture.repo, ".gitignore"), ".pi/\n");
    writeFileSync(join(fixture.repo, "tracked.ts"), "export const tracked = 1;\n");
    await git(fixture.repo, ["add", ".gitignore", "tracked.ts"]);
    await git(fixture.repo, ["commit", "-q", "-m", "ignore pi dir"]);

    const pi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const ignored = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-1", input: { path: ".pi/doc.md" } },
      ctx,
    );
    expect(ignored).toBeUndefined();

    const tracked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "call-2", input: { path: "tracked.ts" } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(tracked?.block).toBe(true);
    expect(tracked?.reason).toContain("primary checkout");

    const untracked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-3", input: { path: "notes.md" } },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(untracked?.block).toBe(true);
  });

  it("keeps failing closed for ignored and versioned writes on a detached HEAD", async () => {
    writeFileSync(join(fixture.repo, ".gitignore"), ".pi/\n");
    await git(fixture.repo, ["add", ".gitignore"]);
    await git(fixture.repo, ["commit", "-q", "-m", "ignore pi dir"]);
    await git(fixture.repo, ["checkout", "--detach", "-q"]);

    const pi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const ignored = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-1", input: { path: ".pi/doc.md" } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(ignored?.block).toBe(true);
    expect(ignored?.reason).toContain("could not be read");

    const tracked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "call-2", input: { path: ".gitignore" } },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(tracked?.block).toBe(true);
  });

  it("applies the bash write guard with gitignored exemptions and leaves reads alone", async () => {
    writeFileSync(join(fixture.repo, ".gitignore"), ".pi/\n");
    writeFileSync(join(fixture.repo, "tracked.ts"), "export const tracked = 1;\n");
    await git(fixture.repo, ["add", ".gitignore", "tracked.ts"]);
    await git(fixture.repo, ["commit", "-q", "-m", "ignore pi dir"]);

    const pi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const ignored = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "bash-1",
        input: { command: "echo x > .pi/doc.md" },
      },
      ctx,
    );
    expect(ignored).toBeUndefined();

    const blocked = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "bash-2",
        input: { command: "echo x > tracked.ts" },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("primary checkout");

    const read = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "bash-3",
        input: { command: "git status && cat tracked.ts" },
      },
      ctx,
    );
    expect(read).toBeUndefined();
  });

  it("never guards a delegated child session", async () => {
    writeFileSync(join(fixture.repo, "tracked.ts"), "export const tracked = 1;\n");
    await git(fixture.repo, ["add", "tracked.ts"]);
    await git(fixture.repo, ["commit", "-q", "-m", "track file"]);
    const previous = process.env.GENTLE_PI_AGENTS_CHILD;
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      const pi = createFakePi({ settings: {} });
      installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
      const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
      await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

      const edit = await pi.fire(
        "tool_call",
        {
          type: "tool_call",
          toolName: "edit",
          toolCallId: "child-1",
          input: { path: "tracked.ts" },
        },
        ctx,
      );
      expect(edit).toBeUndefined();
      const bash = await pi.fire(
        "tool_call",
        {
          type: "tool_call",
          toolName: "bash",
          toolCallId: "child-2",
          input: { command: "printf x > tracked.ts" },
        },
        ctx,
      );
      expect(bash).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
      else process.env.GENTLE_PI_AGENTS_CHILD = previous;
    }
  });

  it.each([
    ["command lookup", "command -v touch git"],
    ["syntax-only heredoc", "bash -n <<'SCRIPT'\nprintf x > tracked.ts\nSCRIPT"],
    ["named noexec option", "bash -o noexec -c 'printf x > tracked.ts'"],
    ["named noexec after a valued option", "bash -O extglob -o noexec -c 'printf x > tracked.ts'"],
  ])("allows read-only bash: %s", async (_label, command) => {
    const pi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const result = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "bash", toolCallId: "bash-read", input: { command } },
      ctx,
    );
    expect(result).toBeUndefined();
  });
});
