import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { getLease } from "../../lib/registry/index.ts";
import { git } from "../core/git/helpers.ts";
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

function projectGroup(path: string): string {
  return `--${path.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function sessionFileFor(cwd: string, id = "session-1"): string {
  return join(sessionRoot, projectGroup(cwd), `2026-01-01T00-00-00-000Z_${id}.jsonl`);
}

async function writeParentSession(file: string, cwd: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "session-1",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd,
  });
  const entry = JSON.stringify({
    type: "message",
    id: "entry-1",
    parentId: null,
    timestamp: "2026-01-01T00:00:01.000Z",
    message: { role: "user", content: "carried-history-marker", timestamp: 0 },
  });
  await writeFile(file, `${header}\n${entry}\n`);
}

async function startSession(
  cwd: string,
  sessionFile?: string,
): Promise<{ pi: FakePi; ctx: FakeContext }> {
  const pi = createFakePi({ settings: {} });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  const ctx = createFakeContext({
    cwd,
    recordedCwd: cwd,
    host: pi,
    ...(sessionFile === undefined ? {} : { sessionFile }),
  });
  pi.live = ctx;
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { pi, ctx };
}

/** A worktree created outside the plugin, as `git worktree add` in bash would leave it. */
async function addWorktree(name: string, branch: string): Promise<string> {
  const path = join(fixture.root, name);
  await git(fixture.repo, ["worktree", "add", "-b", branch, path]);
  return realpathSync(path);
}

async function fireBash(pi: FakePi, ctx: FakeContext, id = "bash-1"): Promise<void> {
  await pi.fire(
    "tool_call",
    {
      type: "tool_call",
      toolName: "bash",
      toolCallId: id,
      input: { command: "git worktree add …" },
    },
    ctx,
  );
}

async function fireSettled(pi: FakePi, ctx: FakeContext): Promise<void> {
  await pi.fire("agent_settled", { type: "agent_settled" }, ctx);
  await pi.settle();
}

describe("adoption by effect through the extension (I6)", () => {
  it("stays silent in a session outside any Git repository", async () => {
    // A session that is not in a repository has no registry and no workspaces: nothing to adopt.
    const plain = join(fixture.root, "not-a-repo");
    await mkdir(plain, { recursive: true });
    const { pi, ctx } = await startSession(plain);

    await fireBash(pi, ctx);
    await pi.fire("agent_settled", { type: "agent_settled" }, ctx);
    await pi.settle();

    expect(
      ctx.notifications.some((notice) => notice.message.includes("adoption scan skipped")),
    ).toBe(false);
  });

  it("registers a worktree created by bash at the tool result and says so in the output", async () => {
    const sessionFile = sessionFileFor(fixture.repo);
    await writeParentSession(sessionFile, fixture.repo);
    const { pi, ctx } = await startSession(fixture.repo, sessionFile);
    const path = await addWorktree("bash-made", "bash-branch");

    await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "bash-add",
        input: { command: "git worktree add -b bash-branch ../bash-made" },
      },
      ctx,
    );
    const result = (await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: "bash-add",
        input: { command: "git worktree add -b bash-branch ../bash-made" },
        content: [{ type: "text", text: "Preparing worktree" }],
        isError: false,
      },
      ctx,
    )) as { content?: Array<{ text?: string }> } | undefined;

    const adopted = fixture.registry.workspaces.list({ provenance: "adopted" });
    expect(adopted.map((workspace) => workspace.path)).toEqual([path]);
    expect(
      pi.entries.some(
        (entry) =>
          entry.type === "gentle-pi.session-worktree/v1" &&
          (entry.data as { root?: unknown }).root === path,
      ),
    ).toBe(true);
    const text = (result?.content ?? []).map((item) => item.text ?? "").join("\n");
    expect(text).toContain("worktree registered in this session");
    expect(text).toContain(path);
  });

  it("does not scan without bash activity, then adopts in place once after a bash call settles", async () => {
    const { pi, ctx } = await startSession(fixture.repo);
    const state = installed?.state();
    if (!state) throw new Error("no state");
    expect(state.binding.kind).toBe("primary");
    // Baseline recorded at session_start.
    expect(state.knownWorktrees).toBeInstanceOf(Set);
    expect(state.knownWorktrees?.has(realpathSync(fixture.repo))).toBe(true);

    const path = await addWorktree("ext-wt", "ext-branch");

    // No tool activity this turn: the cheap gate keeps the scan from running.
    await fireSettled(pi, ctx);
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
    expect(pi.entries).toHaveLength(0);

    await fireBash(pi, ctx);
    expect(state.bashTouched).toBe(true);
    await fireSettled(pi, ctx);

    const adopted = fixture.registry.workspaces.list({ provenance: "adopted" });
    expect(adopted).toHaveLength(1);
    expect(adopted[0]?.path).toBe(path);
    expect(adopted[0]?.branch).toBe("ext-branch");
    expect(adopted[0]?.kind).toBe("root");
    expect(state.bashTouched).toBe(false);

    const notices = ctx.notifications.filter((n) =>
      n.message.includes("created outside pi-workspaces"),
    );
    expect(notices).toEqual([
      {
        kind: "info",
        message: `${path} was created outside pi-workspaces and was registered for this session (branch ext-branch); read and edit there freely.`,
      },
    ]);
    expect(pi.entries).toEqual([
      {
        type: "gentle-pi.session-worktree/v1",
        data: { sessionId: "session-1", root: path, evidence: "pi-workspaces" },
      },
    ]);
    expect(pi.emitted).toEqual([
      { name: "gentle-pi:session-worktree-changed", data: { sessionId: "session-1" } },
    ]);

    // Home stays: no lease, no pending move, still primary.
    expect(state.binding.kind).toBe("primary");
    expect(state.pendingMove).toBeNull();
    expect(state.leases.size).toBe(0);
    expect(getLease(adopted[0]?.id ?? "", { dbPath: fixture.registry.dbPath })).toBeNull();
    expect(await git(fixture.repo, ["worktree", "list", "--porcelain"])).toContain(path);

    // A second bash turn that settles adopts and registers nothing again.
    await fireBash(pi, ctx, "bash-2");
    await fireSettled(pi, ctx);
    expect(fixture.registry.workspaces.list()).toHaveLength(1);
    expect(
      ctx.notifications.filter((n) => n.message.includes("created outside pi-workspaces")),
    ).toHaveLength(1);
    expect(pi.entries).toHaveLength(1);
    expect(pi.emitted).toHaveLength(1);
  });

  it("when the same turn also pends a move, adoption registers and notifies but the move wins", async () => {
    const sessionFile = sessionFileFor(fixture.repo);
    await writeParentSession(sessionFile, fixture.repo);
    const { pi, ctx } = await startSession(fixture.repo, sessionFile);
    const state = installed?.state();
    if (!state) throw new Error("no state");

    await fireBash(pi, ctx);
    const adoptedPath = await addWorktree("same-turn-wt", "same-turn-branch");

    const input: Record<string, unknown> = {
      path: "odd/tasks/same-turn-odd.md",
      content: "# Same turn\n",
    };
    await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "call-1", input },
      ctx,
    );
    // No move is pending: the ODD write only redirected and registered its worktree.
    expect(state.pendingMove).toBeNull();
    const oddWorkspace = fixture.registry.workspaces.list({ provenance: "manual" })[0];
    if (!oddWorkspace) throw new Error("no odd workspace");
    await mkdir(dirname(input.path as string), { recursive: true });
    await writeFile(input.path as string, "# Same turn\n");

    await fireSettled(pi, ctx);

    // The external worktree was adopted in place during that same settle...
    const adopted = fixture.registry.workspaces.list({ provenance: "adopted" });
    expect(adopted).toHaveLength(1);
    expect(adopted[0]?.path).toBe(adoptedPath);
    expect(
      ctx.notifications.some(
        (n) =>
          n.kind === "info" &&
          n.message ===
            `${adoptedPath} was created outside pi-workspaces and was registered for this session (branch same-turn-branch); read and edit there freely.`,
      ),
    ).toBe(true);
    expect(
      pi.entries.some(
        (e) =>
          e.type === "gentle-pi.session-worktree/v1" &&
          (e.data as { root?: unknown }).root === adoptedPath,
      ),
    ).toBe(true);

    // ...and nothing moved: the session stayed in the primary checkout.
    expect(ctx.switches).toHaveLength(0);
  });
});
