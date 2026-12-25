import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace, removeWorkspace } from "../../lib/lifecycle/index.ts";
import { acquireLease, getLease, processStartMarker } from "../../lib/registry/index.ts";
import { restoreArchivedWorkspace } from "../../lib/session/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { commitAll, git } from "../core/git/helpers.ts";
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

async function managedWorkspace(): Promise<WorkspaceRecord> {
  return createRootWorkspace(fixture.context());
}

interface Installed {
  extension: InstalledExtension;
  pi: FakePi;
}

function installWith(settings: unknown = {}): Installed {
  const pi = createFakePi({ settings });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  return { extension: installed, pi };
}

const GENTLE_SHELL_WARNING =
  "pi-workspaces: Gentle Shell was not detected; worktree registration and the agent-status panel are unavailable, so the ODD route and adoption are skipped and writes on the primary checkout's principal branch stay blocked. Install Gentle Shell or run Pi through the Gentle Shell launcher.";

/** Strip the Gentle Shell surfaces from an installed fake host, as a plain-Pi host would look. */
function withoutGentleShell(pi: FakePi): void {
  const host = pi as unknown as Record<string, unknown>;
  host.appendEntry = undefined;
  host.registerTool = undefined;
  pi.getAllTools = () => {
    throw new Error("no tool inventory");
  };
}

function gentleShellWarnings(ctx: ReturnType<typeof createFakeContext>): string[] {
  return ctx.notifications
    .filter((notice) => notice.message.includes("Gentle Shell was not detected"))
    .map((notice) => `${notice.kind}:${notice.message}`);
}

describe("session_start classification", () => {
  it("binds a session that starts inside a managed workspace and takes the writer lease", async () => {
    const record = await managedWorkspace();
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: record.path, recordedCwd: record.path });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const state = extension.state();
    expect(state?.binding.kind).toBe("managed");
    expect(ctx.notifications.some((notice) => notice.message.includes("bound to workspace"))).toBe(
      true,
    );
    const lease = getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` });
    expect(lease?.ownerSessionId).toBe("session-1");
    // Starting Pi is not a conversation: nothing is recorded until a user turn starts.
    expect(fixture.registry.associations.currentWorkspaceForSession("session-1")).toBeNull();
  });

  it("starts the idle-completion scan after the previous turn's checkpoint", async () => {
    const record = await managedWorkspace();
    const { pi } = installWith();
    const ctx = createFakeContext({ cwd: record.path, recordedCwd: record.path });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    for (let index = 0; index < 50; index += 1) {
      ctx.sessionEntries.push({
        type: "custom_message",
        id: `plain-${index}`,
        customType: "other",
        content: "not a completion",
        display: false,
        timestamp: "2026-01-02T03:04:05.000Z",
      });
    }
    let numericGets = 0;
    const original = ctx.sessionManager.getEntries.bind(ctx.sessionManager);
    ctx.sessionManager.getEntries = () =>
      new Proxy(original(), {
        get(target, property, receiver) {
          if (typeof property === "string" && /^\d+$/.test(property)) numericGets += 1;
          return Reflect.get(target, property, receiver);
        },
      });
    const turn = () =>
      pi.fire(
        "before_agent_start",
        { type: "before_agent_start", messageType: "user", prompt: "continue", systemPrompt: "" },
        ctx,
      );

    await turn();
    numericGets = 0;
    ctx.sessionEntries.push({
      type: "custom_message",
      id: "plain-new",
      customType: "other",
      content: "not a completion",
      display: false,
      timestamp: "2026-01-02T03:04:06.000Z",
    });
    await turn();

    expect(numericGets).toBeLessThanOrEqual(10);
  });

  it("creates nothing and stays unbound in the protected primary checkout", async () => {
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(extension.state()?.binding.kind).toBe("primary");
    expect(extension.state()?.leases.size).toBe(0);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    const notice = ctx.notifications.find((entry) => entry.message.includes("primary checkout"));
    expect(notice?.kind).toBe("info");
    expect(notice?.message).toContain("pi-workspaces");
    // Opening Pi here is a normal start: nothing is created; the first ODD write routes.
    expect(notice?.message).toContain("odd/tasks");
    expect(notice?.message).not.toContain("launcher");

    const blocked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-2", input: { path: "a.ts" } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("primary checkout");

    const read = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "read", toolCallId: "call-3", input: { path: "a.ts" } },
      ctx,
    );
    expect(read).toBeUndefined();
  });

  it("allows a write in the primary checkout once it is on another branch", async () => {
    await git(fixture.repo, ["checkout", "-q", "-b", "fix/mechanical"]);
    const { pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    // The refusal is about the principal branch, not about the checkout: a mechanical change on a
    // branch of its own needs no ODD and no worktree.
    const allowed = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-1", input: { path: "a.ts" } },
      ctx,
    );
    expect(allowed).toBeUndefined();
  });

  it("blocks a plain write on main, and redirects an ODD write to its worktree instead", async () => {
    const { pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const blocked = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "write",
        toolCallId: "call-1",
        input: { path: "src/a.ts", content: "x" },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("the primary checkout has 'main' checked out");
    expect(blocked?.reason).toContain("Write an ODD at odd/tasks/<feature>.md");

    // An ODD is the exception: it is never written in main, it gets its own worktree.
    const oddInput: Record<string, unknown> = { path: "odd/tasks/feature.md", content: "# F\n" };
    const redirected = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-2", input: oddInput },
      ctx,
    );
    expect(redirected).toBeUndefined();
    const workspace = fixture.registry.workspaces.list()[0];
    if (!workspace) throw new Error("the ODD worktree was not created");
    expect(oddInput.path).toBe(join(workspace.path, "odd/tasks/feature.md"));
  });

  it("on another branch the checkout is writable and an ODD still goes to its worktree", async () => {
    await git(fixture.repo, ["checkout", "-q", "-b", "fix/light"]);
    const { pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const plain = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "write",
        toolCallId: "call-1",
        input: { path: "src/b.ts", content: "y" },
      },
      ctx,
    );
    expect(plain).toBeUndefined();

    const oddInput: Record<string, unknown> = { path: "odd/tasks/other.md", content: "# O\n" };
    await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-2", input: oddInput },
      ctx,
    );
    const workspace = fixture.registry.workspaces.list()[0];
    if (!workspace) throw new Error("the ODD worktree was not created");
    expect(oddInput.path).toBe(join(workspace.path, "odd/tasks/other.md"));
  });

  it("notices a closed workspace's session without blocking it, and binds after restore", async () => {
    const record = await managedWorkspace();
    fixture.registry.sessions.upsert({
      id: "session-1",
      repositoryId: record.repositoryId,
      name: "closed conversation",
    });
    fixture.registry.associations.append({
      sessionId: "session-1",
      workspaceId: record.id,
      cwd: record.path,
    });
    await removeWorkspace({
      ...fixture.context(),
      workspaceId: record.id,
      acknowledgeUniqueCommits: true,
    });

    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: record.path });
    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);

    expect(extension.state()?.binding.kind).toBe("missing");
    const notice = ctx.notifications.find((entry) =>
      entry.message.includes("recorded for this conversation"),
    );
    expect(notice?.message).toContain("closed");
    expect(notice?.message).toContain("restored");
    expect(fixture.registry.associations.currentWorkspaceForSession("session-1")).toBe(record.id);
    const blocked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-closed", input: {} },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(blocked?.block).not.toBe(true);

    await installed?.close();
    installed = null;
    const restored = await restoreArchivedWorkspace({
      workspaceId: record.id,
      repoPath: fixture.repo,
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
    });
    expect(restored.restored).toBe(true);

    const again = installWith();
    const resumeCtx = createFakeContext({ cwd: fixture.repo, recordedCwd: record.path });
    await again.pi.fire("session_start", { type: "session_start", reason: "resume" }, resumeCtx);
    expect(again.extension.state()?.binding.kind).toBe("managed");
    expect(fixture.registry.associations.currentWorkspaceForSession("session-1")).toBe(record.id);
  });

  it("reports the missing-workspace recovery notice without blocking or naming a slash command", async () => {
    const record = await managedWorkspace();
    await rm(record.path, { recursive: true, force: true });
    expect(existsSync(record.path)).toBe(false);

    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: record.path });

    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);

    const state = extension.state();
    expect(state?.binding.kind).toBe("missing");
    const notice = ctx.notifications.find((entry) => entry.message.includes("is missing"));
    expect(notice?.kind).toBe("info");
    expect(notice?.message).not.toMatch(/\/workspace/);
    expect(notice?.message).not.toContain("blocked");
    expect(notice?.message).not.toContain("press V");

    const blocked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "call-1", input: {} },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(blocked?.block).not.toBe(true);
  });

  it("auto-recovers a missing-workspace session when it writes an ODD", async () => {
    const record = await managedWorkspace();
    await rm(record.path, { recursive: true, force: true });

    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: record.path });
    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);
    expect(extension.state()?.binding.kind).toBe("missing");

    const oddInput: Record<string, unknown> = {
      path: "odd/tasks/recovered.md",
      content: "# Recovered\n",
    };
    const routed = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-auto", input: oddInput },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(routed?.block).not.toBe(true);
    const created = fixture.registry.workspaces
      .list()
      .find((workspace) => workspace.id !== record.id);
    if (!created) throw new Error("auto-recovery created no workspace");
    expect(created.primaryOdd).toEqual({ path: "odd/tasks/recovered.md", aliases: [] });
    expect(oddInput.path).toBe(join(created.path, "odd/tasks/recovered.md"));
    expect(fixture.registry.associations.currentWorkspaceForSession("session-1")).toBe(created.id);
  });

  it("under a missing binding still refuses writes into the primary checkout on its principal branch", async () => {
    // A tracked primary source file: the refusal below must leave its content unchanged.
    writeFileSync(join(fixture.repo, "src.ts"), "export const tracked = true;\n");
    await commitAll(fixture.repo, "Track primary source");
    const trackedBefore = readFileSync(join(fixture.repo, "src.ts"), "utf8");
    const record = await managedWorkspace();
    await rm(record.path, { recursive: true, force: true });

    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: record.path });
    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);
    expect(extension.state()?.binding.kind).toBe("missing");

    const input: Record<string, unknown> = {
      path: join(fixture.repo, "src.ts"),
      content: "x\n",
    };
    const blocked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-primary", input },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(blocked?.block === true || input.path !== join(fixture.repo, "src.ts")).toBe(true);
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain("the primary checkout has 'main' checked out");
    expect(readFileSync(join(fixture.repo, "src.ts"), "utf8")).toBe(trackedBefore);

    const bashBlocked = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-primary-bash",
        input: { command: `touch "${join(fixture.repo, "src.ts")}"` },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(bashBlocked?.block).toBe(true);
    expect(existsSync(record.path)).toBe(false);
    expect(readFileSync(join(fixture.repo, "src.ts"), "utf8")).toBe(trackedBefore);

    // A bash command spanning the missing workspace and the primary checkout is refused
    // by the guard as a whole; the restore route must not wave it through.
    const mixedBlocked = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-primary-mixed",
        input: {
          command: `touch "${join(record.path, "notes.txt")}" && touch "${join(fixture.repo, "src.ts")}"`,
        },
      },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(mixedBlocked?.block).toBe(true);
    expect(existsSync(record.path)).toBe(false);
    expect(readFileSync(join(fixture.repo, "src.ts"), "utf8")).toBe(trackedBefore);
    // The principal-branch refusal is whole-command: binding, leases and registry unchanged.
    expect(extension.state()?.binding.kind).toBe("missing");
    expect(extension.state()?.leases.size).toBe(0);
    expect(getLease(record.id, { dbPath: join(fixture.stateDir, "registry.db") })).toBeNull();
    expect(fixture.registry.workspaces.list().map((workspace) => workspace.id)).toEqual([
      record.id,
    ]);
  });

  it("restores addressed workspaces when bash also writes to a writable primary topic branch", async () => {
    const recorded = await managedWorkspace();
    const live = await createRootWorkspace(fixture.context({ name: "topic-sibling" }));
    await rm(recorded.path, { recursive: true, force: true });
    await git(fixture.repo, ["checkout", "-q", "-b", "fix/topic"]);
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: recorded.path });
    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);
    expect(extension.state()?.binding.kind).toBe("missing");
    const command = `touch "./topic.txt" "${join(live.path, "notes.txt")}" "${join(recorded.path, "notes.txt")}"`;
    expect(
      await pi.fire(
        "tool_call",
        { type: "tool_call", toolName: "bash", toolCallId: "topic-mixed", input: { command } },
        ctx,
      ),
    ).toBeUndefined();
    expect(existsSync(recorded.path)).toBe(true);
    expect(existsSync(live.path)).toBe(true);
    expect(extension.state()?.binding.kind).toBe("managed");
    expect(extension.state()?.leases.has(recorded.id)).toBe(true);
    expect(extension.state()?.leases.has(live.id)).toBe(true);
    expect(fixture.registry.associations.currentWorkspaceForSession("session-1")).toBe(recorded.id);
  });

  it("under a missing binding restores the recorded workspace on a bash write into it", async () => {
    const record = await managedWorkspace();
    await rm(record.path, { recursive: true, force: true });
    expect(existsSync(record.path)).toBe(false);

    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: record.path });
    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);
    expect(extension.state()?.binding.kind).toBe("missing");

    const routed = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-bash-restore",
        input: { command: `touch "${join(record.path, "notes.txt")}"` },
      },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(routed?.block).not.toBe(true);
    expect(existsSync(record.path)).toBe(true);
    expect(fixture.registry.workspaces.list()).toHaveLength(1);
  });

  it("under a missing binding a bash write spanning a longer-named live worktree and the recorded missing workspace restores both", async () => {
    const record = await managedWorkspace();
    const live = await createRootWorkspace({
      ...fixture.context(),
      name: "a-much-longer-lived-workspace-name",
    });
    expect(live.path.length).toBeGreaterThan(record.path.length);
    await rm(record.path, { recursive: true, force: true });
    expect(existsSync(record.path)).toBe(false);

    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: record.path });
    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);
    expect(extension.state()?.binding.kind).toBe("missing");

    const routed = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-bash-restore-multi",
        input: {
          command:
            `touch "${join(live.path, "live-notes.txt")}" && ` +
            `echo x > "${join(record.path, "notes.txt")}"`,
        },
      },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(routed?.block).not.toBe(true);
    expect(existsSync(live.path)).toBe(true);
    expect(existsSync(record.path)).toBe(true);
    expect(fixture.registry.workspaces.get(live.id)?.lifecycle).toBe("active");
    expect(fixture.registry.workspaces.get(record.id)?.lifecycle).toBe("active");
    expect(extension.state()?.binding.kind).toBe("managed");
    expect(extension.state()?.leases.has(record.id)).toBe(true);
    expect(extension.state()?.leases.has(live.id)).toBe(true);
    expect(fixture.registry.associations.currentWorkspaceForSession("session-1")).toBe(record.id);
  });

  it("still refuses a multi-worktree bash write when retried against the same live writer lease", async () => {
    const recorded = await managedWorkspace();
    const live = await createRootWorkspace(
      fixture.context({ name: "substantially-longer-active-sibling" }),
    );
    const dbPath = join(fixture.stateDir, "registry.db");
    acquireLease(
      live.id,
      { sessionId: "other-writer", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath },
    );
    await rm(recorded.path, { recursive: true, force: true });
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: recorded.path });
    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);
    expect(extension.state()?.binding.kind).toBe("missing");
    const command = `touch "${join(live.path, "notes.txt")}" && touch "${join(recorded.path, "notes.txt")}"`;
    for (const toolCallId of ["first-attempt", "retry"]) {
      expect(
        await pi.fire(
          "tool_call",
          { type: "tool_call", toolName: "bash", toolCallId, input: { command } },
          ctx,
        ),
      ).toMatchObject({ block: true, reason: expect.stringContaining("other-writer") });
      expect(getLease(live.id, { dbPath })?.ownerSessionId).toBe("other-writer");
    }
    expect(extension.state()?.binding.kind).toBe("missing");
    expect(existsSync(recorded.path)).toBe(false);
  });

  it("under a missing binding restores the recorded workspace for an absolute ODD write inside it without creating a new workspace", async () => {
    const record = await managedWorkspace();
    await rm(record.path, { recursive: true, force: true });
    expect(existsSync(record.path)).toBe(false);

    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: record.path });
    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);
    expect(extension.state()?.binding.kind).toBe("missing");

    const target = join(record.path, "odd/tasks/new-feature.md");
    const input: Record<string, unknown> = { path: target, content: "# New\n" };
    const routed = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-abs-odd", input },
      ctx,
    )) as { block?: boolean } | undefined;
    expect(routed?.block).not.toBe(true);
    expect(input.path).toBe(target);
    expect(existsSync(record.path)).toBe(true);
    expect(fixture.registry.workspaces.list()).toHaveLength(1);
    expect(fixture.registry.workspaces.list()[0]?.id).toBe(record.id);
  });

  it("keeps one lease across reloads and records association history", async () => {
    const record = await managedWorkspace();
    const { pi } = installWith();
    const ctx = createFakeContext({ cwd: record.path, recordedCwd: record.path });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const first = getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` });
    await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      ctx,
    );
    await pi.fire("session_start", { type: "session_start", reason: "reload" }, ctx);
    await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      ctx,
    );
    const second = getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` });

    expect(second?.ownerSessionId).toBe(first?.ownerSessionId);
    expect(second?.generation).toBeGreaterThanOrEqual(first?.generation ?? 0);
    expect(fixture.registry.associations.listForSession("session-1")).toHaveLength(1);
  });

  it("is a complete no-op when the enabled switch is off", async () => {
    const { extension, pi } = installWith({ piWorkspaces: { enabled: false } });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(extension.state()).toBeNull();
    expect(ctx.notifications).toHaveLength(0);
    expect(fixture.registry.associations.listForSession("session-1")).toHaveLength(0);
    const write = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-1", input: {} },
      ctx,
    );
    expect(write).toBeUndefined();
  });

  it("degrades with a warning when the working directory is not a Git repository", async () => {
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: "/tmp", recordedCwd: "/tmp" });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(extension.state()?.binding.kind).toBe("unavailable");
    expect(ctx.notifications.some((notice) => /git repository/i.test(notice.message))).toBe(true);
  });

  it("takes over a lease this session and process already hold, without a conflict or a new generation", async () => {
    const record = await managedWorkspace();
    const { extension, pi } = installWith();
    const ctx = createFakeContext({
      cwd: record.path,
      recordedCwd: record.path,
      sessionId: "session-7",
    });
    // The router acquires the lease before switching, so the new session finds it already its own.
    const acquired = acquireLease(
      record.id,
      { sessionId: "session-7", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: `${fixture.stateDir}/registry.db` },
    );

    await pi.fire("session_start", { type: "session_start", reason: "resume" }, ctx);

    const lease = getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` });
    expect(lease?.generation).toBe(acquired.generation);
    expect(lease?.ownerSessionId).toBe("session-7");
    expect(extension.state()?.leases.get(record.id)).toBe(acquired.generation);
    expect(ctx.notifications.some((notice) => /already leased/.test(notice.message))).toBe(false);
  });

  it("releases the lease on session shutdown", async () => {
    const record = await managedWorkspace();
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: record.path, recordedCwd: record.path });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` })).not.toBeNull();

    await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);

    expect(getLease(record.id, { dbPath: `${fixture.stateDir}/registry.db` })).toBeNull();
    expect(extension.state()).toBeNull();
  });

  it("records passing requirements and notifies nothing when Gentle Shell is present", async () => {
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(extension.state()?.requirements).toEqual({
      available: true,
      missing: [],
      degraded: false,
    });
    expect(gentleShellWarnings(ctx)).toEqual([]);
  });

  it("warns once at session_start when Gentle Shell is missing, naming what is missing", async () => {
    const { extension, pi } = installWith();
    withoutGentleShell(pi);
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(extension.state()?.requirements?.available).toBe(false);
    expect(extension.state()?.requirements?.degraded).toBe(true);
    const warnings = gentleShellWarnings(ctx);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`warning:${GENTLE_SHELL_WARNING}`);
    expect(warnings[0]).toContain("appendEntry");
    expect(warnings[0]).toContain("getAllTools");
    expect(warnings[0]).toContain("registerTool");
  });

  it("re-probes at before_agent_start but notifies only once per session when Gentle Shell disappears", async () => {
    const { extension, pi } = installWith();
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(gentleShellWarnings(ctx)).toEqual([]);

    withoutGentleShell(pi);
    await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      ctx,
    );
    expect(extension.state()?.requirements?.degraded).toBe(true);
    expect(gentleShellWarnings(ctx)).toHaveLength(1);

    await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      ctx,
    );
    expect(gentleShellWarnings(ctx)).toHaveLength(1);
  });

  it("does not re-notify at before_agent_start when session_start already warned", async () => {
    const { pi } = installWith();
    withoutGentleShell(pi);
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      ctx,
    );

    expect(gentleShellWarnings(ctx)).toHaveLength(1);
  });

  it("degraded skips the ODD route, adoption and the move while the guard still blocks primary writes", async () => {
    const { extension, pi } = installWith();
    withoutGentleShell(pi);
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const state = extension.state();
    expect(state?.binding.kind).toBe("primary");
    expect(state?.requirements?.degraded).toBe(true);

    // The ODD route is skipped: the path is not rewritten, nothing is created, no move is due.
    const oddInput = { path: "odd/tasks/feature.md", content: "# feature" };
    const blocked = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-odd", input: oddInput },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(oddInput.path).toBe("odd/tasks/feature.md");
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(state?.pendingMove).toBeNull();
    expect(pi.entries).toHaveLength(0);
    // The write guard keeps blocking primary-checkout writes exactly as before.
    expect(blocked?.block).toBe(true);

    // Adoption by effect is skipped at agent_settled even after bash activity.
    const external = join(fixture.root, "ext-wt");
    await git(fixture.repo, ["worktree", "add", "-b", "ext-branch", external]);
    await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "bash", toolCallId: "bash-1", input: { command: "true" } },
      ctx,
    );
    await pi.fire("agent_settled", { type: "agent_settled" }, ctx);
    await pi.settle();
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(pi.entries).toHaveLength(0);
  });

  it("probes nothing and notifies nothing when disabled, even on a throwing host", async () => {
    const pi = createFakePi({ settings: { piWorkspaces: { enabled: false } } });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    let probes = 0;
    pi.getAllTools = () => {
      probes += 1;
      throw new Error("must not be probed");
    };
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(probes).toBe(0);
    expect(ctx.notifications).toHaveLength(0);
    expect(installed.state()).toBeNull();
  });
});

describe("session registration on the first user turn", () => {
  const header = (id: string, cwd: string, timestamp: string) =>
    JSON.stringify({ type: "session", version: 3, id, cwd, timestamp });
  const userMessage = (timestamp: string) =>
    JSON.stringify({
      type: "message",
      id: `entry-${timestamp}`,
      parentId: null,
      timestamp,
      message: { role: "user", content: "real question", timestamp: Date.parse(timestamp) },
    });

  it("creates no session or association at session_start, only after the first turn", async () => {
    const record = await managedWorkspace();
    const { pi } = installWith();
    const sessionFiles = join(fixture.root, "session-files");
    mkdirSync(sessionFiles, { recursive: true });
    const file = join(sessionFiles, "managed-session.jsonl");
    const future = record.lastActivityAt + 60_000;
    const sessionHeader = header("session-1", record.path, new Date(future - 5_000).toISOString());
    // At session start Pi has only written the header: there is no user turn yet.
    writeFileSync(file, `${sessionHeader}\n`);
    const ctx = createFakeContext({
      cwd: record.path,
      recordedCwd: record.path,
      sessionId: "session-1",
      sessionFile: file,
    });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    expect(fixture.registry.sessions.get("session-1")).toBeNull();
    expect(fixture.registry.associations.listForSession("session-1")).toHaveLength(0);
    expect(fixture.registry.workspaces.get(record.id)?.lastActivityAt).toBe(record.lastActivityAt);

    // The first user turn is persisted in the file before Pi starts the agent run.
    writeFileSync(
      file,
      `${[sessionHeader, userMessage(new Date(future).toISOString())].join("\n")}\n`,
    );
    await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      ctx,
    );

    const session = fixture.registry.sessions.get("session-1");
    expect(session?.file).toBe(file);
    expect(session?.lastActivityAt).toBe(future);
    expect(fixture.registry.associations.currentWorkspaceForSession("session-1")).toBe(record.id);
    expect(fixture.registry.workspaces.get(record.id)?.lastActivityAt).toBe(future);

    await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      ctx,
    );
    expect(fixture.registry.associations.listForSession("session-1")).toHaveLength(1);
  });

  it("registers a primary session on its first turn without an association", async () => {
    const { pi } = installWith();
    const sessionFiles = join(fixture.root, "session-files");
    mkdirSync(sessionFiles, { recursive: true });
    const file = join(sessionFiles, "primary-session.jsonl");
    const activity = "2024-12-03T14:05:00.000Z";
    const sessionHeader = header("session-p", fixture.repo, "2024-12-03T14:00:00.000Z");
    writeFileSync(file, `${sessionHeader}\n`);
    const ctx = createFakeContext({
      cwd: fixture.repo,
      recordedCwd: fixture.repo,
      sessionId: "session-p",
      sessionFile: file,
    });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(fixture.registry.sessions.get("session-p")).toBeNull();

    writeFileSync(file, `${[sessionHeader, userMessage(activity)].join("\n")}\n`);
    await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: "" },
      ctx,
    );

    const session = fixture.registry.sessions.get("session-p");
    expect(session?.file).toBe(file);
    expect(session?.lastActivityAt).toBe(Date.parse(activity));
    expect(fixture.registry.associations.listForSession("session-p")).toHaveLength(0);
  });
});
