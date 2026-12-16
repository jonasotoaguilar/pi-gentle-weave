import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import {
  createGentleShellAdapter,
  GENTLE_SHELL_CONTINUE_TOOL,
  GENTLE_SHELL_RUN_TOOL,
  WORKSPACE_FIELD,
} from "../../lib/adapter/index.ts";
import type { PiToolInfo } from "../../lib/api.ts";
import {
  INACTIVE_ADAPTER_REASON,
  interceptDelegation,
  NO_WRITER_LEASE_REASON,
} from "../../lib/delegation.ts";
import { resolveRepository } from "../../lib/git/index.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import type { RuntimeRepository, RuntimeState } from "../../lib/runtime.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { commitAll, git, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import {
  createFakeContext,
  createFakePi,
  type FakeContext,
  type FakePi,
  runtimeState,
} from "./fake.ts";

const RUN_TOOL = "subagent_run";
const CONTINUE_TOOL = "subagent_continue";
const BACKGROUND_RESULT = "gentle-agents.result";

let h: LifecycleFixture;
let repository: RuntimeRepository;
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
  const info = await resolveRepository(h.repo);
  const record = h.registry.repositories.upsert({
    commonDir: info.commonDir,
    primaryPath: info.primaryPath,
  });
  repository = {
    id: record.id,
    commonDir: record.commonDir,
    topLevel: info.topLevel,
    primaryPath: record.primaryPath,
  };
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

async function managedParent(name = "parent"): Promise<WorkspaceRecord> {
  return createRootWorkspace({ ...h.context(), name });
}

function childOf(parentId: string): WorkspaceRecord[] {
  return h.registry.workspaces.list({ parentWorkspaceId: parentId });
}

async function launch(
  input: Record<string, unknown>,
  toolCallId = `launch-${++counter}`,
): Promise<{ result: unknown; input: Record<string, unknown>; toolCallId: string }> {
  const result = await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: RUN_TOOL, toolCallId, input },
    ctx,
  );
  return { result, input, toolCallId };
}

async function complete(toolCallId: string, taskId: string, status: string): Promise<unknown> {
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

function directState(options: {
  parent: WorkspaceRecord;
  leases?: Map<string, number>;
  discovered?: boolean;
  strict?: boolean;
  rolePolicies?: RuntimeState["config"]["rolePolicies"];
}): RuntimeState {
  const created = createGentleShellAdapter();
  if (options.discovered !== false) created.discover(SHELL_TOOLS);
  return runtimeState({
    adapter: created,
    binding: { kind: "managed", workspace: options.parent },
    registry: h.registry,
    repository,
    config: {
      ...h.config,
      strict: options.strict ?? true,
      ...(options.rolePolicies === undefined ? {} : { rolePolicies: options.rolePolicies }),
    },
    stateDir: h.stateDir,
    leases: options.leases ?? new Map([[options.parent.id, 1]]),
  });
}

async function worktreeList(): Promise<string> {
  return await git(h.repo, ["worktree", "list", "--porcelain"]);
}

describe("verify launches bypass every delegation guard", () => {
  it("does not block verify from primary on main, with or without workspace_root", async () => {
    await start(h.repo);
    expect(installed?.state()?.binding.kind).toBe("primary");
    const workspacesBefore = h.registry.workspaces.list();

    for (const entry of [
      { agent: "verify", task: "review the change", mode: "task" },
      { agent: "verify", task: "review primary", mode: "task", [WORKSPACE_FIELD]: h.repo },
    ]) {
      const input: Record<string, unknown> = { ...entry };
      const before = JSON.stringify(input);
      const toolCallId = `verify-primary-${++counter}`;
      const result = await pi.fire(
        "tool_call",
        { type: "tool_call", toolName: RUN_TOOL, toolCallId, input },
        ctx,
      );

      expect(result, toolCallId).toBeUndefined();
      expect(JSON.stringify(input), toolCallId).toBe(before);
      expect(h.registry.delegations.list(), toolCallId).toHaveLength(0);
      expect(h.registry.workspaces.list(), toolCallId).toEqual(workspacesBefore);
    }
  });

  it("does not block verify from a bound managed session without a lease", async () => {
    const parent = await managedParent();
    const state = directState({ parent, leases: new Map() });

    for (const entry of [
      { agent: "verify", task: "review" },
      { agent: "verify", task: "review worktree", [WORKSPACE_FIELD]: parent.path },
    ]) {
      const input: Record<string, unknown> = { ...entry };
      const before = JSON.stringify(input);
      const result = await interceptDelegation({
        state,
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: input,
      });

      expect(result).toBeNull();
      expect(JSON.stringify(input)).toBe(before);
      expect(h.registry.delegations.list()).toHaveLength(0);
      expect(childOf(parent.id)).toHaveLength(0);
    }
  });

  it("does not block verify when the adapter is inactive in strict mode", async () => {
    const parent = await managedParent();
    const state = directState({ parent, discovered: false });
    const input: Record<string, unknown> = {
      agent: "verify",
      task: "review",
      [WORKSPACE_FIELD]: parent.path,
    };
    const before = JSON.stringify(input);

    const result = await interceptDelegation({
      state,
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(JSON.stringify(input)).toBe(before);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(childOf(parent.id)).toHaveLength(0);
  });

  it("ignores a configured blocked policy for verify", async () => {
    const parent = await managedParent();
    const state = directState({
      parent,
      rolePolicies: { ...h.config.rolePolicies, verify: "blocked" },
    });
    const input: Record<string, unknown> = { agent: "verify", task: "review" };
    const before = JSON.stringify(input);

    const result = await interceptDelegation({
      state,
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(JSON.stringify(input)).toBe(before);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(childOf(parent.id)).toHaveLength(0);
  });

  it("leaves verify+explore batches untouched with no rows or workspaces", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const workspacesBefore = h.registry.workspaces.list();
    const worktreesBefore = await worktreeList();
    const batch: Array<Record<string, unknown>> = [
      { agent: "verify", task: "review", [WORKSPACE_FIELD]: parent.path },
      { agent: "explore", task: "map" },
    ];
    const before = JSON.stringify(batch);

    const result = await launch(batch as unknown as Record<string, unknown>);

    expect(result.result).toBeUndefined();
    expect(JSON.stringify(batch)).toBe(before);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(workspacesBefore);
    expect(await worktreeList()).toBe(worktreesBefore);
  });

  it("forwards verify with a worker child workspace_root byte-identically and keeps the result integrable", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const workerInput: Record<string, unknown> = {
      agent: "worker",
      task: "implement",
      mode: "task",
    };
    await launch(workerInput, "worker-launch");
    const child = childOf(parent.id)[0];
    if (child === undefined) throw new Error("expected worker child");
    await writeFileAt(child.path, "src.ts", "worker edit\n");
    const workerResult = await complete("worker-launch", "task-worker", "completed");
    expect(blockText(workerResult)).toContain(child.path);
    const integration = h.registry.integrations.listForWorkspace(child.id)[0];
    if (integration === undefined) throw new Error("expected retained integration");
    expect(integration.status).toBe("pending");

    const workspacesBefore = h.registry.workspaces.list();
    const worktreesBefore = await worktreeList();
    const delegationsBefore = h.registry.delegations.list();
    const verifyInput: Record<string, unknown> = {
      agent: "verify",
      task: "verify the worker result",
      mode: "task",
      [WORKSPACE_FIELD]: child.path,
    };
    const keysBefore = Object.keys(verifyInput);
    const before = JSON.stringify(verifyInput);

    const verify = await launch(verifyInput, "verify-launch");

    expect(verify.result).toBeUndefined();
    expect(Object.keys(verifyInput)).toEqual(keysBefore);
    expect(JSON.stringify(verifyInput)).toBe(before);
    expect(verifyInput[WORKSPACE_FIELD]).toBe(child.path);
    expect(h.registry.delegations.list()).toEqual(delegationsBefore);
    expect(h.registry.delegations.list().filter((row) => row.role === "verify")).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(workspacesBefore);
    expect(await worktreeList()).toBe(worktreesBefore);
    expect(existsSync(child.path)).toBe(true);

    const verifyResult = await complete("verify-launch", "task-verify", "completed");
    expect(verifyResult).toBeUndefined();
    expect(h.registry.integrations.listForWorkspace(child.id)).toHaveLength(1);
    expect(h.registry.integrations.get(integration.id)?.status).toBe("pending");

    const tool = pi.tools.get("candidate_changes");
    if (tool === undefined) throw new Error("candidate_changes is not registered");
    const executed = await tool.execute(
      `reconcile-${++counter}`,
      { action: "integrate", id: integration.id },
      undefined,
      undefined,
      ctx,
    );
    const text = executed.content
      .map((item) =>
        typeof item === "object" && item !== null && "text" in item
          ? String((item as { text: unknown }).text)
          : "",
      )
      .join("\n");
    expect(text).not.toContain("blocked");
    expect(h.registry.integrations.get(integration.id)?.status).toBe("merged");
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("worker edit\n");
  });

  it("leaves verify completion messages and background acks untouched", async () => {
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

    const background = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "Subagent verify finished.",
          display: true,
          timestamp: 1_700_000_000_500,
          details: { gentleAgents: { taskId: "task-verify-bg", status: "completed" } },
        },
      },
      ctx,
    );
    expect(background).toBeUndefined();
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.integrations.listForWorkspace(parent.id)).toHaveLength(0);
  });

  it("leaves subagent_continue of a verify task untouched", async () => {
    const parent = await managedParent();
    const legacy = h.registry.delegations.create({
      role: "verify",
      parentWorkspaceId: parent.id,
    });
    h.registry.delegations.attachTask(legacy.id, "task-verify-legacy");
    const rowBefore = h.registry.delegations.get(legacy.id);
    const state = directState({ parent, leases: new Map() });
    const input: Record<string, unknown> = {
      task_id: "task-verify-legacy",
      prompt: "continue the verification",
      mode: "task",
    };
    const before = JSON.stringify(input);

    const result = await interceptDelegation({
      state,
      toolName: CONTINUE_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(JSON.stringify(input)).toBe(before);
    expect(h.registry.delegations.get(legacy.id)).toEqual(rowBefore);
    expect(h.registry.delegations.list()).toHaveLength(1);
    expect(childOf(parent.id)).toHaveLength(0);
  });
});

describe("worker handling stays isolated and guarded", () => {
  it("handles the worker of a mixed verify+worker batch normally and leaves verify untouched", async () => {
    const parent = await managedParent();
    await start(parent.path);
    const verifyEntry: Record<string, unknown> = {
      agent: "verify",
      task: "review",
      [WORKSPACE_FIELD]: parent.path,
    };
    const verifyBefore = JSON.stringify(verifyEntry);
    const workerEntry: Record<string, unknown> = { agent: "worker", task: "implement" };
    const batch = [verifyEntry, workerEntry];

    const result = await launch(batch as unknown as Record<string, unknown>, "mixed-batch");

    expect(result.result).toBeUndefined();
    expect(JSON.stringify(verifyEntry)).toBe(verifyBefore);
    expect(batch[1]?.[WORKSPACE_FIELD]).toBeDefined();
    expect(batch[1]?.[WORKSPACE_FIELD]).not.toBe(parent.path);
    const children = childOf(parent.id);
    expect(children).toHaveLength(1);
    expect(children[0]?.kind).toBe("worker");
    expect(batch[1]?.[WORKSPACE_FIELD]).toBe(children[0]?.path);
    const delegations = h.registry.delegations.list();
    expect(delegations).toHaveLength(1);
    expect(delegations[0]?.role).toBe("worker");
    expect(delegations[0]?.childWorkspaceId).toBe(children[0]?.id);
  });

  it("still guards a worker in a mixed batch when the session has no writer lease", async () => {
    const parent = await managedParent();
    const state = directState({ parent, leases: new Map() });
    const batch: Array<Record<string, unknown>> = [
      { agent: "verify", task: "review" },
      { agent: "worker", task: "implement" },
    ];
    const before = JSON.stringify(batch);

    const result = await interceptDelegation({
      state,
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toEqual({ block: true, reason: NO_WRITER_LEASE_REASON });
    expect(JSON.stringify(batch)).toBe(before);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(childOf(parent.id)).toHaveLength(0);
  });

  it("still guards a worker in a mixed batch when the adapter is inactive in strict mode", async () => {
    const parent = await managedParent();
    const state = directState({ parent, discovered: false });
    const batch: Array<Record<string, unknown>> = [
      { agent: "verify", task: "review" },
      { agent: "worker", task: "implement" },
    ];

    const result = await interceptDelegation({
      state,
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toEqual({ block: true, reason: INACTIVE_ADAPTER_REASON });
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(childOf(parent.id)).toHaveLength(0);
  });

  it("leaves a repository_root worker launch untouched with no lease or an inactive adapter", async () => {
    const parent = await managedParent();
    const original = { agent: "worker", task: "other project", repository_root: "/elsewhere" };
    for (const state of [
      directState({ parent, leases: new Map() }),
      directState({ parent, discovered: false }),
    ]) {
      const input: Record<string, unknown> = { ...original };
      const result = await interceptDelegation({
        state,
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: input,
      });
      expect(result).toBeNull();
      expect(input).toEqual(original);
    }
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(childOf(parent.id)).toHaveLength(0);
  });

  it("blocks a worker launch with a registry-unavailable reason when the registry is missing", async () => {
    const parent = await managedParent();
    const state = runtimeState({
      adapter: directState({ parent }).adapter,
      binding: { kind: "managed", workspace: parent },
      registry: null,
      repository,
      config: { ...h.config, strict: true },
      stateDir: h.stateDir,
      leases: new Map([[parent.id, 1]]),
    });
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };

    const result = await interceptDelegation({
      state,
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toMatch(/registry.*unavailable|no managed workspace/i);
    expect(input).toEqual({ agent: "worker", task: "implement" });

    // The same strict fail-closed applies to a continuation when the registry cannot prove the
    // task's role; the call runs nothing and its arguments stay unchanged.
    const continuation: Record<string, unknown> = { task_id: "task-unknown-role" };
    const continued = await interceptDelegation({
      state,
      toolName: GENTLE_SHELL_CONTINUE_TOOL,
      toolInput: continuation,
    });
    expect(continued?.block).toBe(true);
    expect(continued?.reason).toMatch(/registry.*unavailable|no managed workspace/i);
    expect(continuation).toEqual({ task_id: "task-unknown-role" });
  });
});
