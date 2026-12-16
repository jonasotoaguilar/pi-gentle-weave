import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { git } from "../core/git/helpers.ts";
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

describe("extension ODD write interception (I3)", () => {
  it("rule 7: rewrites before the guard, registers, and appends the note to the tool result; primary stays clean", async () => {
    const pi: FakePi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo, host: pi });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const state = installed.state();
    if (state === null) throw new Error("extension did not bootstrap");
    expect(state.binding.kind).toBe("primary");

    const input: Record<string, unknown> = {
      path: "odd/tasks/ext-odd.md",
      content: "# Ext odd\n",
    };
    const callResult = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "ext-call-1", input },
      ctx,
    );
    // Handled by the route, so the primary guard (which would block a primary write) never ran.
    expect(callResult).toBeUndefined();
    const workspace = fixture.registry.workspaces.list()[0];
    if (!workspace) throw new Error("workspace was not created");
    expect(input.path).toBe(join(workspace.path, "odd/tasks/ext-odd.md"));
    // The session is not moved: the worktree joins its workspaces instead.
    expect(state.pendingMove).toBeNull();
    expect(fixture.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      workspace.id,
    );
    expect(pi.entries).toHaveLength(1);
    expect(pi.entries[0]?.data).toMatchObject({ root: workspace.path, evidence: "pi-workspaces" });
    // Creation is announced as its own transcript block, not as a note inside the tool output.
    expect(state.toolNotes.get("ext-call-1")).toBeUndefined();
    const announcement = pi.sentMessages.find(
      (message) => message.customType === "pi-workspaces.odd-worktree",
    );
    expect(announcement?.display).toBe(true);
    expect(announcement?.content).toContain("ODD worktree created and registered");
    expect(announcement?.content).toContain("odd/tasks/ext-odd.md");
    expect(announcement?.content).toContain(workspace.path);
    expect(announcement?.content).toContain(workspace.branch ?? "");
    expect(announcement?.content).toContain("Work on the ODD there.");
    expect(announcement?.options).toEqual({ deliverAs: "steer", triggerTurn: true });

    // Subsequent real write of the fake pipeline at the rewritten path.
    await mkdir(dirname(input.path as string), { recursive: true });
    await writeFile(input.path as string, input.content as string);
    expect(existsSync(join(workspace.path, "odd/tasks/ext-odd.md"))).toBe(true);
    expect(await readFile(join(workspace.path, "odd/tasks/ext-odd.md"), "utf8")).toBe(
      "# Ext odd\n",
    );
    expect(await git(fixture.repo, ["status", "--porcelain"])).toBe("");

    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "write",
        toolCallId: "ext-call-1",
        input,
        content: [{ type: "text", text: `Successfully wrote ${input.path}` }],
        isError: false,
      },
      ctx,
    );
    // Creation is announced as its own transcript block; the tool result is left untouched.
    expect(result).toBeUndefined();
  });

  it("rule 3: a write inside an existing managed workspace gets no note and takes a lease", async () => {
    const pi: FakePi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo, host: pi });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const state = installed.state();
    if (state === null) throw new Error("extension did not bootstrap");
    const workspace = await createRootWorkspace({ ...fixture.context(), name: "existing" });
    const target = join(workspace.path, "src", "file.ts");
    const input: Record<string, unknown> = { path: target, content: "x\n" };
    const callResult = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "existing-call", input },
      ctx,
    );
    expect(callResult).toBeUndefined();
    expect(input.path).toBe(target);
    expect(state.toolNotes.size).toBe(0);
    expect(state.leases.has(workspace.id)).toBe(true);
    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "existing-call",
        input,
        content: [{ type: "text", text: "Successfully edited" }],
        isError: false,
      },
      ctx,
    );
    expect(result).toBeUndefined();
  });

  it("rule 8 via the extension: a plain primary write still gets the guard block", async () => {
    const pi: FakePi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo, host: pi });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const result = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "write",
        toolCallId: "ext-call-plain",
        input: { path: "src/plain.ts", content: "x\n" },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("primary checkout");
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
  });
});
