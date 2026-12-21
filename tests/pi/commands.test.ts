import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace, forceCloseWorkspace } from "../../lib/lifecycle/index.ts";
import { diagnosticsLines } from "../../lib/manager.ts";
import { createManagerActions } from "../../lib/tui/index.ts";
import { writeFileAt } from "../core/git/helpers.ts";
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

interface Started {
  extension: InstalledExtension;
  pi: FakePi;
  ctx: ReturnType<typeof createFakeContext>;
}

async function startInPrimary(settings: unknown = {}): Promise<Started> {
  const pi = createFakePi({ settings });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { extension: installed, pi, ctx };
}

function commandHandler(pi: FakePi, name: string) {
  const command = pi.commands.get(name);
  if (command === undefined) throw new Error(`command not registered: ${name}`);
  return command.handler;
}

/** The panel's actions, driven directly: every workspace operation lives behind them now. */
function actionsOf(extension: InstalledExtension) {
  const state = extension.state();
  if (state === null) throw new Error("the extension did not bootstrap");
  return createManagerActions(state);
}

describe("workspace command surface", () => {
  it("registers /workspace, the read-only /workspace-status, /odd-tracked, /pr-strategy, /content-quality and /skills", async () => {
    const { pi } = await startInPrimary();
    expect([...pi.commands.keys()]).toEqual([
      "workspace",
      "workspace-status",
      "odd-tracked",
      "pr-strategy",
      "content-quality",
      "skills",
    ]);
  });

  it("command descriptions state what each command does, without its panel's keybindings", async () => {
    const { pi } = await startInPrimary();
    const keybinding = /↑|↓|\benter\b|\besc\b|\bctrl\+|\bj\/k\b/;
    for (const [name, command] of pi.commands) {
      const description = command.description ?? "";
      expect(description, name).not.toBe("");
      expect(description, name).not.toMatch(keybinding);
    }
  });

  it("alt+e runs /workspace even while a turn is running: looking never waits", async () => {
    const { pi, ctx } = await startInPrimary();
    const shortcut = pi.shortcuts.get("alt+e");
    expect(shortcut).toBeDefined();

    shortcut?.handler({ ...ctx, isIdle: () => false });
    shortcut?.handler({ ...ctx, isIdle: () => true });

    // Both presses reach the manager; the busy refusal lives in the two switching actions.
    expect(pi.userMessages).toEqual([
      { text: "/workspace", expandPromptTemplates: true },
      { text: "/workspace", expandPromptTemplates: true },
    ]);
  });

  it("/workspace-status prints the diagnostics report and changes nothing", async () => {
    const { pi, ctx } = await startInPrimary();
    const before = fixture.registry.workspaces.list().length;

    await commandHandler(pi, "workspace-status")("", ctx);

    const report = ctx.notifications.at(-1)?.message ?? "";
    expect(report).toContain("pi-workspaces status");
    expect(report).toContain("binding: primary(unbound)");
    expect(fixture.registry.workspaces.list()).toHaveLength(before);
  });

  it("/workspace opens the manager seam and shows the registry list", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const { pi, ctx } = await startInPrimary();

    await commandHandler(pi, "workspace")("", ctx);

    const report = ctx.notifications.map((notice) => notice.message).join("\n");
    expect(report).toContain(workspace.displayName);
    expect(report).toContain(workspace.path);
    expect(report).toContain("showing the registry list instead");
  });

  it("/workspace opens the panel for an argument instead of routing anything", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    const { pi, ctx } = await startInPrimary();

    await commandHandler(pi, "workspace")("__route unknown-nonce", ctx);

    const report = ctx.notifications.map((notice) => notice.message).join("\n");
    expect(report).toContain(workspace.displayName);
    expect(report).toContain("showing the registry list instead");
    expect(pi.userMessages).toHaveLength(0);
  });

  it("the command explains the disabled switch instead of creating anything", async () => {
    const pi = createFakePi({ settings: { piWorkspaces: { enabled: false } } });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await commandHandler(pi, "workspace")("", ctx);

    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(ctx.notifications[0]?.message).toContain("disabled");
  });
});

describe("panel actions", () => {
  it("the status report lists a pending integration and what is unavailable, not configuration", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    fixture.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: workspace.id,
      executionStatus: "succeeded",
      integrationStatus: "pending",
    });

    const { extension } = await startInPrimary();
    const report = diagnosticsLines(extension.state() as never).join("\n");

    expect(report).toContain("binding: primary(unbound)");
    expect(report).toContain("pending integrations: 1");
    expect(report).toContain("problems:");
    expect(report).toContain("capability:completionHook");
    // No lease line for a session bound to no workspace, and no configuration or counters.
    expect(report).not.toContain("writer lease");
    for (const noise of ["config.", "adapter.", "target.", "unfinished operations: 0"]) {
      expect(report).not.toContain(noise);
    }
  });

  it("Enter on a workspace row is a panel action, not a hidden session pick", async () => {
    // The rail no longer resumes "the most recent" conversation: the rule that could resume a
    // session nobody selected was deleted with the action that did it, so the panel keeps the
    // conversation switch in the sessions column only.
    const { extension } = await startInPrimary();
    const state = extension.state();
    if (state === null) throw new Error("not bootstrapped");
    const actions = createManagerActions(state);
    expect(Object.hasOwn(actions, "openWorkspace")).toBe(false);
  });

  it("C offers a clean worktree, previews it, and removes nothing without confirmation", async () => {
    const root = await createRootWorkspace(fixture.context());
    const { extension } = await startInPrimary();
    const before = fixture.registry.workspaces.list().length;

    const preview = await actionsOf(extension).previewCleanup("project", "clean");

    expect(preview.ok, preview.message).toBe(true);
    // A managed worktree with nothing uncommitted is a clean candidate now.
    expect(preview.message).toContain("Remove 1 worktree?");
    expect(fixture.registry.workspaces.list()).toHaveLength(before);
    expect(fixture.registry.workspaces.get(root.id)?.lifecycle).not.toBe("archived");
  });

  it("restores a closed workspace and refuses to resume its conversation first", async () => {
    const workspace = await createRootWorkspace(fixture.context({ name: "closed-restore" }));
    fixture.registry.sessions.upsert({
      id: "session-closed",
      repositoryId: workspace.repositoryId,
      name: "closed conversation",
      file: join(fixture.root, "sessions", "closed.jsonl"),
    });
    fixture.registry.associations.append({
      sessionId: "session-closed",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    await forceCloseWorkspace({
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      workspaceId: workspace.id,
    });

    const { extension } = await startInPrimary();
    const state = extension.state();
    if (state === null) throw new Error("not bootstrapped");
    const controls = { resume: () => {}, startConversation: () => {} };
    const actions = createManagerActions(state, controls);
    const blocked = await actions.resumeSession("session-closed");
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain("closed");
    expect(blocked.message).toContain("restore");

    const restored = await actions.restoreWorkspace?.(workspace.id);
    expect(restored?.ok, restored?.message).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("C force names what it would discard and still waits for confirmation", async () => {
    const root = await createRootWorkspace(fixture.context());
    await writeFileAt(root.path, "late.txt", "uncommitted work\n");
    const { extension } = await startInPrimary();
    const actions = actionsOf(extension);

    expect((await actions.previewCleanup("project", "clean")).message).toBe(
      "Cleanup: nothing to remove in this project.",
    );
    const forced = await actions.previewCleanup("project", "force");
    // Short summary: worktree count and what is lost.
    expect(forced.message).toBe("Remove 1 worktree? Losing 1 modified file.");
    expect(fixture.registry.workspaces.get(root.id)?.lifecycle).not.toBe("archived");
  });
});
