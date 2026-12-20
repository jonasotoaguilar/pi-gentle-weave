import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import type { PiToolInfo } from "../../lib/api.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { integrateRetained } from "../../lib/reconcile/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { commitAll, git, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

const RUN_TOOL = "subagent_run";
const BACKGROUND_RESULT = "gentle-agents.result";

let h: LifecycleFixture;
let installed: InstalledExtension | null = null;
let pi: FakePi;
let ctx: FakeContext;
let counter = 0;

const PI_TOOLS: PiToolInfo[] = SHELL_TOOLS.map((tool) => ({
  name: tool.name,
  parameters: {
    type: "object",
    properties: Object.fromEntries(
      (tool.parameters ?? []).map((name) => [name, { type: "string" }]),
    ),
  },
}));

beforeEach(async () => {
  h = await setupLifecycle();
  await writeFileAt(h.repo, "src.ts", "base source\n");
  await commitAll(h.repo, "files");
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await h.cleanup();
});

async function start(cwd: string): Promise<void> {
  pi = createFakePi({ settings: {}, tools: PI_TOOLS });
  installed = install(pi, { stateDir: h.stateDir, mergeCycle: async () => null });
  ctx = createFakeContext({ cwd, recordedCwd: cwd });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
}

async function managedParent(): Promise<WorkspaceRecord> {
  return createRootWorkspace({ ...h.context(), name: "parent" });
}

async function launch(input: Record<string, unknown>, toolCallId = `launch-${++counter}`) {
  const result = await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: RUN_TOOL, toolCallId, input },
    ctx,
  );
  return { result, input, toolCallId };
}

async function complete(toolCallId: string, taskId: string, status: string) {
  return await pi.fire(
    "tool_result",
    {
      type: "tool_result",
      toolName: RUN_TOOL,
      toolCallId,
      input: {},
      content: [{ type: "text", text: "Subagent finished." }],
      details: { gentleAgents: { taskId, status } },
      isError: false,
    },
    ctx,
  );
}

function blockText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> } | undefined)?.content ?? [];
  return content.at(-1)?.text ?? "";
}

function messageText(result: unknown): string {
  const content = (result as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (typeof content !== "string") {
    throw new Error(`expected message content: ${JSON.stringify(result)}`);
  }
  return content;
}

async function worktreeList(): Promise<string> {
  return await git(h.repo, ["worktree", "list", "--porcelain"]);
}

async function snapshotRefs(): Promise<string> {
  return await git(h.repo, ["for-each-ref", "refs/pi-workspaces/snapshots"]);
}

function childOf(parentId: string): WorkspaceRecord[] {
  return h.registry.workspaces.list({ parentWorkspaceId: parentId });
}

describe("verify stays untouched", () => {
  it("leaves verify untouched with no child worktree or delegation row", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const worktreesBefore = await worktreeList();
    const workspacesBefore = h.registry.workspaces.list();

    const { result, input } = await launch({ agent: "verify", task: "review", mode: "task" });

    expect(result).toBeUndefined();
    expect(input).toEqual({ agent: "verify", task: "review", mode: "task" });
    expect(h.registry.workspaces.list()).toEqual(workspacesBefore);
    expect(await worktreeList()).toBe(worktreesBefore);
    expect(h.registry.workspaces.list({ kind: "verify" })).toHaveLength(0);
    expect(childOf(parent.id)).toHaveLength(0);
    expect(h.registry.delegations.list()).toHaveLength(0);

    // A worker still gets its own isolated child exactly as before.
    const workerInput: Record<string, unknown> = { agent: "worker", task: "implement" };
    const worker = await launch(workerInput);
    expect(worker.result).toBeUndefined();
    const children = childOf(parent.id);
    expect(children).toHaveLength(1);
    expect(children[0]?.kind).toBe("worker");
    expect(workerInput.workspace_root).toBe(children[0]?.path);
    // Candidate worker worktrees are NOT registered with Gentle Shell's session-worktree registry,
    // so their unapproved changes never appear in the shell's ordinary changes surface.
    expect(pi.entries).not.toContainEqual({
      type: "gentle-pi.session-worktree/v1",
      data: { sessionId: "session-1", root: children[0]?.path, evidence: "pi-workspaces" },
    });
  });

  it("rewrites parent and primary worktree paths in the worker prompt to its isolated worktree", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const task = `Worktree: ${parent.path} (spec: ${parent.path}/odd/tasks/x.md)\nRepo: ${h.repo}`;
    const input: Record<string, unknown> = {
      agent: "worker",
      task,
      context: `Repo root: ${h.repo}`,
      mode: "task",
    };
    const { result } = await launch(input);
    expect(result).toBeUndefined();
    const child = childOf(parent.id)[0];
    if (child === undefined) throw new Error("expected worker child");
    expect(input.workspace_root).toBe(child.path);
    expect(input.task).toBe(
      `Worktree: ${child.path} (spec: ${child.path}/odd/tasks/x.md)\nRepo: ${child.path}`,
    );
    expect(input.context).toBe(`Repo root: ${child.path}`);
    expect(String(input.task)).not.toContain(parent.path);
    expect(String(input.task)).not.toContain(h.repo);
  });

  it("forwards a worker child workspace_root untouched when verify names it", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const workerInput: Record<string, unknown> = { agent: "worker", task: "implement" };
    await launch(workerInput, "worker-launch");
    const child = childOf(parent.id)[0];
    if (child === undefined) throw new Error("expected worker child");
    await writeFileAt(child.path, "src.ts", "worker edit\n");

    const workspacesBefore = h.registry.workspaces.list();
    const worktreesBefore = await worktreeList();
    const verifyInput: Record<string, unknown> = {
      agent: "verify",
      task: "verify the worker result",
      mode: "task",
      workspace_root: child.path,
    };
    const verify = await launch(verifyInput, "verify-launch");

    expect(verify.result).toBeUndefined();
    expect(verifyInput.workspace_root).toBe(child.path);
    expect(h.registry.workspaces.list()).toEqual(workspacesBefore);
    expect(await worktreeList()).toBe(worktreesBefore);
    expect(existsSync(child.path)).toBe(true);
    const verifyDelegations = h.registry.delegations
      .list()
      .filter((delegation) => delegation.role === "verify");
    expect(verifyDelegations).toHaveLength(0);

    const workerBlock = blockText(await complete("worker-launch", "task-worker", "completed"));
    expect(workerBlock).toContain(child.path);
    expect(h.registry.integrations.listForWorkspace(child.id)).toHaveLength(1);

    const verifyBlock = await complete("verify-launch", "task-verify", "completed");
    expect(verifyBlock).toBeUndefined();
    const integrations = h.registry.integrations.listForWorkspace(child.id);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("pending");
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("base source\n");
  });

  it("leaves a background verify launch and completion untouched", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const verifyInput: Record<string, unknown> = {
      agent: "verify",
      task: "verify in background",
      mode: "background",
    };
    await launch(verifyInput, "verify-bg");
    const ack = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "verify-bg",
        input: verifyInput,
        content: [{ type: "text", text: "Started verify in background." }],
        details: { gentleAgents: { taskId: "task-verify-bg", status: "running" } },
        isError: false,
      },
      ctx,
    );
    expect(ack).toBeUndefined();

    const result = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "Subagent verify finished.",
          display: true,
          timestamp: 1_700_000_000_300,
          details: { gentleAgents: { taskId: "task-verify-bg", status: "completed" } },
        },
      },
      ctx,
    );

    expect(result).toBeUndefined();
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list({ kind: "verify" })).toHaveLength(0);
    expect(h.registry.workspaces.list({ provenance: "delegated" })).toHaveLength(0);
    expect(h.registry.integrations.listForWorkspace(parent.id)).toHaveLength(0);
  });
});

describe("worker reuse of an existing isolated worktree", () => {
  it("reuses the same child worktree without a new child or snapshot and retains its delta", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const firstInput: Record<string, unknown> = { agent: "worker", task: "implement" };
    await launch(firstInput, "first-worker");
    const child = childOf(parent.id)[0];
    if (child === undefined) throw new Error("expected worker child");
    const firstDelegation = h.registry.delegations.list({ parentWorkspaceId: parent.id })[0];
    if (firstDelegation === undefined) throw new Error("expected first delegation");
    await writeFileAt(child.path, "src.ts", "first worker edit\n");
    await complete("first-worker", "task-first", "completed");
    expect(h.registry.integrations.listForWorkspace(child.id)).toHaveLength(1);

    const workspacesBefore = h.registry.workspaces.list();
    const worktreesBefore = await worktreeList();
    const snapshotsBefore = await snapshotRefs();
    const followInput: Record<string, unknown> = {
      agent: "worker",
      task: "fix the failing check in the same environment",
      mode: "task",
      workspace_root: child.path,
    };
    const follow = await launch(followInput, "follow-worker");

    expect(follow.result).toBeUndefined();
    expect(followInput.workspace_root).toBe(child.path);
    expect(h.registry.workspaces.list()).toEqual(workspacesBefore);
    expect(childOf(parent.id)).toHaveLength(1);
    expect(await worktreeList()).toBe(worktreesBefore);
    expect(await snapshotRefs()).toBe(snapshotsBefore);
    const delegations = h.registry.delegations.list({ childWorkspaceId: child.id });
    expect(delegations).toHaveLength(2);
    const followDelegation = delegations.at(-1);
    if (followDelegation === undefined) throw new Error("expected follow-up delegation");
    expect(followDelegation.id).not.toBe(firstDelegation.id);
    expect(followDelegation.parentWorkspaceId).toBe(firstDelegation.parentWorkspaceId);
    expect(followDelegation.role).toBe("worker");

    await writeFileAt(child.path, "follow.ts", "follow-up change\n");
    const block = blockText(await complete("follow-worker", "task-follow", "completed"));

    expect(block).toContain(`in isolated worktree ${child.path}`);
    expect(block).not.toContain("candidate_changes");
    const integrations = h.registry.integrations.listForWorkspace(child.id);
    const own = integrations.filter(
      (integration) => integration.delegationId === followDelegation.id,
    );
    expect(own).toHaveLength(1);
    expect(own[0]?.status).toBe("pending");
    expect(block).toContain(own[0]?.id ?? "missing integration id");
    expect(h.registry.delegations.get(followDelegation.id)?.integrationStatus).toBe("pending");
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("base source\n");
    expect(existsSync(join(parent.path, "follow.ts"))).toBe(false);

    const followIntegration = own[0];
    if (followIntegration === undefined) throw new Error("expected follow-up integration");
    const merged = await integrateRetained({
      registry: h.registry,
      config: h.config,
      integrationId: followIntegration.id,
      stateDir: h.stateDir,
      lockDir: h.stateDir,
    });
    expect(merged.status).toBe("merged");
    expect(merged.applied).toBe(true);
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("first worker edit\n");
    expect(await readFile(join(parent.path, "follow.ts"), "utf8")).toBe("follow-up change\n");
  });
});

describe("mode-aware completion text", () => {
  it("appends the isolated-worker completion to the synchronous tool_result", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const input: Record<string, unknown> = { agent: "worker", task: "implement", mode: "task" };
    await launch(input, "sync-worker");
    const child = childOf(parent.id)[0];
    if (child === undefined) throw new Error("expected worker child");
    await writeFileAt(child.path, "src.ts", "sync change\n");

    const result = await complete("sync-worker", "task-sync", "completed");
    const content = (result as { content?: unknown[] } | undefined)?.content ?? [];
    expect(content.length).toBeGreaterThanOrEqual(2);
    expect(content[0]).toEqual({ type: "text", text: "Subagent finished." });
    expect(content.slice(0, -1)).toEqual([{ type: "text", text: "Subagent finished." }]);
    const block = blockText(result);
    const integration = h.registry.integrations.listForWorkspace(child.id)[0];
    const id = integration?.id ?? "missing integration id";

    expect(block).toBe(
      `pi-workspaces: candidate changes ${id} in isolated worktree ${child.path}.`,
    );
    expect(block).not.toContain("inspect");
    expect(block).not.toContain("Work done in");
  });

  it("puts the isolated-worker completion on the background gentle-agents.result message", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const input: Record<string, unknown> = {
      agent: "worker",
      task: "implement",
      mode: "background",
    };
    await launch(input, "bg-worker");
    const child = childOf(parent.id)[0];
    if (child === undefined) throw new Error("expected worker child");
    const ack = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "bg-worker",
        input,
        content: [{ type: "text", text: "Started in background." }],
        details: { gentleAgents: { taskId: "task-bg", status: "running" } },
        isError: false,
      },
      ctx,
    );
    expect(blockText(ack)).toContain(`isolated worktree: ${child.path}`);
    expect(blockText(ack)).not.toContain("candidate changes");

    await writeFileAt(child.path, "src.ts", "background change\n");
    const sentBefore = pi.sentMessages.length;
    const result = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "Subagent worker finished.",
          display: true,
          timestamp: 1_700_000_000_400,
          details: { gentleAgents: { taskId: "task-bg", status: "completed" } },
        },
      },
      ctx,
    );
    expect(result).toMatchObject({
      message: { content: expect.stringContaining("Subagent worker finished.") },
    });
    expect(
      pi.sentMessages
        .slice(sentBefore)
        .filter((message) => message.customType === "pi-workspaces.integration"),
    ).toHaveLength(0);
    const content = String((result as { message?: { content?: unknown } })?.message?.content ?? "");
    const integration = h.registry.integrations.listForWorkspace(child.id)[0];
    const id = integration?.id ?? "missing integration id";

    expect(
      content.startsWith(
        `pi-workspaces: candidate changes ${id} in isolated worktree ${child.path}.`,
      ),
    ).toBe(true);
    expect(content).not.toContain("inspect");
  });
});
