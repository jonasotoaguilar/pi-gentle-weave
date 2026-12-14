import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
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
    installed = install(pi, { stateDir: fixture.stateDir });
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
    expect(state.toolNotes.get("ext-call-1")).toContain(workspace.path);

    // Subsequent real write of the fake pipeline at the rewritten path.
    await mkdir(dirname(input.path as string), { recursive: true });
    await writeFile(input.path as string, input.content as string);
    expect(existsSync(join(workspace.path, "odd/tasks/ext-odd.md"))).toBe(true);
    expect(await readFile(join(workspace.path, "odd/tasks/ext-odd.md"), "utf8")).toBe(
      "# Ext odd\n",
    );
    expect(await git(fixture.repo, ["status", "--porcelain"])).toBe("");

    const result = (await pi.fire(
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
    )) as { content?: readonly unknown[] } | undefined;
    expect(result?.content).toBeDefined();
    const texts = (result?.content ?? []).map((item) =>
      typeof item === "object" && item !== null && "text" in item
        ? String((item as { text: unknown }).text)
        : "",
    );
    const joined = texts.join("\n");
    expect(joined).toContain(`Successfully wrote ${input.path}`);
    expect(joined).toContain(join(workspace.path, "odd/tasks/ext-odd.md"));
    expect(joined).toContain(workspace.branch ?? "");
    expect(joined).toContain("ODD worktree ready at");
    expect(joined).toContain("work on the ODD in that worktree");
    expect(joined).not.toContain("will move there");
  });

  it("rule 8 via the extension: a plain primary write still gets the guard block", async () => {
    const pi: FakePi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir });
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
