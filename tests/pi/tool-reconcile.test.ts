import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import type {
  PiSessionEntry,
  PiToolDefinition,
  PiToolExecutionResult,
  PiToolInfo,
} from "../../lib/api.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { acquireParentLockAsync } from "../../lib/reconcile/lock.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { commitAll, git, tryGit, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

const RUN_TOOL = "subagent_run";
const CONTINUE_TOOL = "subagent_continue";
const TOOL = "candidate_changes";

const PI_TOOLS: PiToolInfo[] = SHELL_TOOLS.map((tool) => ({
  name: tool.name,
  parameters: {
    type: "object",
    properties: Object.fromEntries(
      (tool.parameters ?? []).map((name) => [name, { type: "string" }]),
    ),
  },
}));

let fixture: LifecycleFixture;
let parent: WorkspaceRecord;
let installed: InstalledExtension | null;
let pi: FakePi;
let ctx: FakeContext;
let counter = 0;

interface Companion {
  delegationId: string;
  childWorkspaceId: string;
  childPath: string;
  integrationId: string;
}

beforeEach(async () => {
  fixture = await setupLifecycle();
  await writeFileAt(fixture.repo, "src.ts", "base source\n");
  await commitAll(fixture.repo, "files");
  parent = await createRootWorkspace({ ...fixture.context(), name: "parent" });
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await fixture.cleanup();
});

async function start(cwd = parent.path, sessionId = "session-1"): Promise<void> {
  pi = createFakePi({ settings: {}, tools: PI_TOOLS });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  ctx = createFakeContext({ cwd, recordedCwd: cwd, sessionId });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
}

function definition(): PiToolDefinition {
  const tool = pi.tools.get(TOOL);
  if (tool === undefined) throw new Error(`${TOOL} is not registered`);
  return tool;
}

async function call(params: unknown, context: FakeContext = ctx): Promise<string> {
  const result: PiToolExecutionResult = await definition().execute(
    `call-${++counter}`,
    params,
    undefined,
    undefined,
    context,
  );
  return result.content
    .map((item) =>
      typeof item === "object" && item !== null && "text" in item
        ? String((item as { text: unknown }).text)
        : "",
    )
    .join("\n");
}

/** Launch one managed worker and finish it with a retained change, so a decision is pending. */
async function retainedWorker(taskId = "task-1"): Promise<Companion> {
  const input: Record<string, unknown> = { agent: "worker", task: "implement" };
  await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: RUN_TOOL, toolCallId: `launch-${++counter}`, input },
    ctx,
  );
  const delegation = fixture.registry.delegations.list({ parentWorkspaceId: parent.id }).at(-1);
  if (delegation === undefined) throw new Error("expected one delegation");
  fixture.registry.delegations.attachTask(delegation.id, taskId);
  const child =
    delegation.childWorkspaceId === null
      ? null
      : fixture.registry.workspaces.get(delegation.childWorkspaceId);
  if (child === null) throw new Error("expected one child workspace");

  await writeFileAt(child.path, "feature.ts", "child work\n");
  await pi.fire(
    "tool_result",
    {
      type: "tool_result",
      toolName: RUN_TOOL,
      toolCallId: `result-${++counter}`,
      input: {},
      content: [{ type: "text", text: "Subagent worker finished." }],
      details: { gentleAgents: { taskId, status: "completed" } },
      isError: false,
    },
    ctx,
  );
  const retained = fixture.registry.integrations.listForWorkspace(child.id);
  const pending = retained.find((integration) => integration.delegationId === delegation.id);
  if (pending === undefined) throw new Error("expected one retained integration");
  return {
    delegationId: delegation.id,
    childWorkspaceId: child.id,
    childPath: child.path,
    integrationId: pending.id,
  };
}

/** Continue the retained worker the way the model does: one task id and one prompt. */
async function continueWorker(taskId: string): Promise<void> {
  const input: Record<string, unknown> = { task_id: taskId, prompt: "fix the defect" };
  const blocked = await pi.fire(
    "tool_call",
    {
      type: "tool_call",
      toolName: CONTINUE_TOOL,
      toolCallId: `continue-${++counter}`,
      input,
    },
    ctx,
  );
  expect(blocked).toBeUndefined();
  expect(input).toEqual({ task_id: taskId, prompt: "fix the defect" });
}

/**
 * Launch one worker from a primary-bound session into the managed root `parent` via
 * `workspace_root`, with no session↔parent association row: the shape of a resumed primary
 * session that launched into a registered root worktree.
 */
async function retainedFromPrimaryIntoParent(taskId = "task-primary"): Promise<Companion> {
  await git(fixture.repo, ["checkout", "-q", "-b", "feature/registered-parent"]);
  await start(fixture.repo, "session-1");
  expect(installed?.state()?.binding.kind).toBe("primary");
  expect(
    fixture.registry.associations
      .listForSession("session-1")
      .some((row) => row.workspaceId === parent.id),
  ).toBe(false);

  const callId = `launch-primary-${++counter}`;
  const input: Record<string, unknown> = {
    agent: "worker",
    task: "implement",
    mode: "task",
    workspace_root: parent.path,
  };
  const blocked = await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: RUN_TOOL, toolCallId: callId, input },
    ctx,
  );
  expect(blocked).toBeUndefined();
  const delegation = fixture.registry.delegations.list({ parentWorkspaceId: parent.id }).at(-1);
  if (delegation === undefined) throw new Error("expected one delegation");
  expect(delegation.launchingSessionId).toBe("session-1");
  expect(delegation.parentWorkspaceId).toBe(parent.id);
  fixture.registry.delegations.attachTask(delegation.id, taskId);
  const child =
    delegation.childWorkspaceId === null
      ? null
      : fixture.registry.workspaces.get(delegation.childWorkspaceId);
  if (child === null) throw new Error("expected one child workspace");

  await writeFileAt(child.path, "feature.ts", "child work\n");
  await pi.fire(
    "tool_result",
    {
      type: "tool_result",
      toolName: RUN_TOOL,
      toolCallId: callId,
      input,
      content: [{ type: "text", text: "Subagent worker finished." }],
      details: { gentleAgents: { taskId, status: "completed" } },
      isError: false,
    },
    ctx,
  );
  const pending = fixture.registry.integrations
    .listForWorkspace(child.id)
    .find((integration) => integration.delegationId === delegation.id);
  if (pending === undefined) throw new Error("expected one retained integration");
  // The deciding session is still the primary one that launched the delegation.
  expect(installed?.state()?.binding.kind).toBe("primary");
  return {
    delegationId: delegation.id,
    childWorkspaceId: child.id,
    childPath: child.path,
    integrationId: pending.id,
  };
}

/** Record a host `session_worktree_register` entry on this session's branch. */
function registerRoot(root: string, sessionId = "session-1"): void {
  (ctx.sessionEntries as PiSessionEntry[]).push({
    type: "custom",
    id: `registered-${++counter}`,
    customType: "gentle-pi.session-worktree/v1",
    data: { sessionId, root, evidence: "user" },
  });
}

/** Everything about the parent worktree a refused decision must not change. */
async function parentFacts(): Promise<{ status: string; head: string }> {
  return {
    status: (await git(parent.path, ["status", "--porcelain=v2"])).trimEnd(),
    head: (await git(parent.path, ["rev-parse", "HEAD"])).trim(),
  };
}

/**
 * What a ref points at, or null when it does not exist.
 *
 * Comparing the target, not just its presence, is what catches a pin that was moved or re-pointed
 * at another object while the state was supposed to stay exactly as it was.
 */
async function refTarget(ref: string): Promise<string | null> {
  const target = await tryGit(parent.path, ["rev-parse", "--verify", "--quiet", ref]);
  return target === null ? null : target.trim();
}

async function refExists(ref: string): Promise<boolean> {
  return (await refTarget(ref)) !== null;
}

/**
 * Every retained-state row and the parent's Git facts: the state a refused continuation must leave
 * exactly as it was, including the target each changeset pin points at. The database files are not
 * compared byte for byte because every tool call renews the session's writer lease, which writes
 * that heartbeat to the registry.
 */
async function noWriteFacts(input: {
  children: readonly string[];
  integrations: readonly string[];
}) {
  return {
    delegations: fixture.registry.delegations.list(),
    workspaces: fixture.registry.workspaces.list(),
    integrations: fixture.registry.workspaces
      .list()
      .flatMap((workspace) => fixture.registry.integrations.listForWorkspace(workspace.id)),
    parent: {
      head: (await git(parent.path, ["rev-parse", "HEAD"])).trim(),
      tree: (await git(parent.path, ["rev-parse", "HEAD^{tree}"])).trim(),
      status: (await git(parent.path, ["status", "--porcelain=v2"])).trimEnd(),
      worktrees: await git(parent.path, ["worktree", "list", "--porcelain"]),
    },
    children: input.children.map((path) => [path, existsSync(path)] as const),
    refs: await Promise.all(
      input.integrations.map(async (id) => {
        const ref = `refs/pi-workspaces/changesets/${id}`;
        return [ref, await refTarget(ref)] as const;
      }),
    ),
  };
}

describe("candidate_changes", () => {
  it("is registered codemode-only with only integrate and discard", async () => {
    await start();
    const tool = definition();
    expect(tool.name).toBe("candidate_changes");
    expect(tool.label).toBe("Candidate changes");
    expect(tool.exposure).toBe("codemode");
    expect(pi.activeTools.has("candidate_changes")).toBe(false);
    expect(tool.description).toBe(
      "Integrate a finished worker's retained candidate changes into your current worktree at a safe boundary, or discard them and their isolated worktree; neither action commits or stages, and never remove a candidate worktree manually.",
    );
    expect(tool.description).not.toContain("\n");
    expect(tool.promptSnippet).toBe(
      "Integrate or discard worker candidate changes (candidate_changes)",
    );
    expect(Buffer.byteLength(tool.promptSnippet ?? "")).toBeLessThanOrEqual(80);
    const guidelines: string = (
      Array.isArray(tool.promptGuidelines) ? tool.promptGuidelines : [tool.promptGuidelines ?? ""]
    ).join("\n");
    expect(Buffer.byteLength(guidelines)).toBeLessThanOrEqual(512);
    expect(guidelines).toContain("candidate_changes");
    const parameters = tool.parameters as {
      properties?: {
        action?: { enum?: string[]; description?: string };
        id?: { description?: string };
      };
    };
    expect(parameters.properties?.action?.enum).toEqual(["integrate", "discard"]);
    expect(parameters.properties?.action?.description).toContain("integrate");
    expect(parameters.properties?.id?.description).toContain("Integration id");
    expect(JSON.stringify(tool.parameters)).not.toContain("inspect");
  });

  it("rejects the removed inspect action cleanly without touching the parent worktree", async () => {
    await start();
    const worker = await retainedWorker();
    const before = await parentFacts();

    await expect(call({ action: "inspect", id: worker.integrationId })).rejects.toThrow(
      /action.*integrate, discard/,
    );

    expect(await parentFacts()).toEqual(before);
    expect(existsSync(join(parent.path, "feature.ts"))).toBe(false);
    expect(existsSync(worker.childPath)).toBe(true);
  });

  it("integrate applies the retained change, never commits, and removes the child worktree", async () => {
    await start();
    const worker = await retainedWorker();
    const before = (await git(parent.path, ["rev-parse", "HEAD"])).trim();

    const text = await call({ action: "integrate", id: worker.integrationId });

    expect(await readFile(join(parent.path, "feature.ts"), "utf8")).toBe("child work\n");
    expect((await git(parent.path, ["rev-parse", "HEAD"])).trim()).toBe(before);
    expect(existsSync(worker.childPath)).toBe(false);
    expect(text).toBe(`integrated: +1 -0 changes merged in ${parent.path}`);
  });

  it("discard drops the retained change and removes the child worktree", async () => {
    await start();
    const worker = await retainedWorker();

    const text = await call({ action: "discard", id: worker.integrationId });

    expect(existsSync(join(parent.path, "feature.ts"))).toBe(false);
    expect(existsSync(worker.childPath)).toBe(false);
    expect(text).toBe("discarded: +1 -0 changes deleted");
  });

  it("refuses integrate and discard while the continued attempt runs", async () => {
    await start();
    const worker = await retainedWorker();
    await continueWorker("task-1");
    expect(fixture.registry.delegations.get(worker.delegationId)?.executionStatus).toBe("running");
    const before = await parentFacts();

    const integrated = await call({ action: "integrate", id: worker.integrationId });
    const dropped = await call({ action: "discard", id: worker.integrationId });

    expect(integrated).toContain("running");
    expect(integrated).toContain(worker.delegationId);
    expect(integrated).toContain("nothing was");
    expect(dropped).toContain("running");
    expect(dropped).toContain(worker.delegationId);
    expect(dropped).toContain("nothing was");

    expect(await parentFacts()).toEqual(before);
    expect(existsSync(join(parent.path, "feature.ts"))).toBe(false);
    expect(existsSync(worker.childPath)).toBe(true);
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("pending");
    expect(await refExists(`refs/pi-workspaces/changesets/${worker.integrationId}`)).toBe(true);
  });

  it("names the safe-point blocker and retry guidance when integrate stays pending", async () => {
    await start();
    const worker = await retainedWorker();
    const other = fixture.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
      executionStatus: "running",
    });
    const text = await call({ action: "integrate", id: worker.integrationId });
    expect(text).toContain("status pending");
    expect(text).toContain(`Waiting at a safe point: writer still running (${other.id})`);
    expect(text).toContain("retry candidate_changes once that writer settles");
    expect(existsSync(worker.childPath)).toBe(true);
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("pending");
  });

  it("refuses a continuation while candidate_changes holds the parent decision", async () => {
    await start();
    const worker = await retainedWorker();
    const input: Record<string, unknown> = { task_id: "task-1", prompt: "fix the defect" };
    // The decision takes the parent's reconciliation lock; the test holds it so that both sides
    // meet deterministically instead of racing for the scheduler.
    const lock = await acquireParentLockAsync(fixture.stateDir, parent.id);
    const decided = call({ action: "discard", id: worker.integrationId });
    // The decision is parked on the lock the test holds: this is the exact state the refused
    // continuation must leave behind when it returns.
    const snapshot = await noWriteFacts({
      children: [worker.childPath],
      integrations: [worker.integrationId],
    });
    let blocked: unknown;
    let after: Awaited<ReturnType<typeof noWriteFacts>> | null = null;
    try {
      blocked = await pi.fire(
        "tool_call",
        { type: "tool_call", toolName: CONTINUE_TOOL, toolCallId: "continue-locked", input },
        ctx,
      );
      after = await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      });
    } finally {
      lock.release();
    }
    const text = await decided;

    // The refused continuation wrote nothing: every retained-state row and ref is as it was.
    expect(after).toEqual(snapshot);
    expect(blocked).toMatchObject({ block: true });
    expect((blocked as { reason: string }).reason).toContain("another operation");
    expect(input).toEqual({ task_id: "task-1", prompt: "fix the defect" });
    expect(fixture.registry.delegations.get(worker.delegationId)?.executionStatus).toBe(
      "succeeded",
    );
    // Only the decision went through, and it went through completely.
    expect(text.toLowerCase()).toContain("discard");
    expect(existsSync(worker.childPath)).toBe(false);
    expect(await refExists(`refs/pi-workspaces/changesets/${worker.integrationId}`)).toBe(false);
  });

  it("refuses a session that is not bound to a root workspace", async () => {
    await start();
    const worker = await retainedWorker();
    await start(worker.childPath);
    expect(installed?.state()?.binding.kind).toBe("managed");

    await expect(call({ action: "integrate", id: worker.integrationId })).rejects.toThrow(/root/);
  });

  it("refuses an unknown action and a missing id", async () => {
    await start();
    const worker = await retainedWorker();

    await expect(call({ action: "apply", id: worker.integrationId })).rejects.toThrow(/action/);
    await expect(call({ action: "integrate" })).rejects.toThrow(/id/);
  });

  it("lets a primary session integrate into a parent root it registered with this session", async () => {
    const worker = await retainedFromPrimaryIntoParent();
    registerRoot(parent.path);

    const text = await call({ action: "integrate", id: worker.integrationId });

    expect(text).toBe(`integrated: +1 -0 changes merged in ${parent.path}`);
    expect(await readFile(join(parent.path, "feature.ts"), "utf8")).toBe("child work\n");
    expect(existsSync(join(fixture.repo, "feature.ts"))).toBe(false);
    expect(existsSync(worker.childPath)).toBe(false);
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("merged");
  });

  it("refuses the same primary-launched integration without the registration", async () => {
    const worker = await retainedFromPrimaryIntoParent();
    const before = await parentFacts();

    await expect(call({ action: "integrate", id: worker.integrationId })).rejects.toThrow(
      /not associated with this session and is not the primary checkout/,
    );
    await expect(call({ action: "discard", id: worker.integrationId })).rejects.toThrow(
      /not associated with this session and is not the primary checkout/,
    );

    expect(await parentFacts()).toEqual(before);
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("pending");
    expect(existsSync(worker.childPath)).toBe(true);
  });

  it("a registration for another session or an unrelated path does not authorize the parent", async () => {
    const worker = await retainedFromPrimaryIntoParent();

    registerRoot(parent.path, "session-other");
    await expect(call({ action: "integrate", id: worker.integrationId })).rejects.toThrow(
      /not associated with this session and is not the primary checkout/,
    );
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("pending");

    (ctx.sessionEntries as PiSessionEntry[]).length = 0;
    registerRoot(join(fixture.root, "elsewhere"));
    await expect(call({ action: "integrate", id: worker.integrationId })).rejects.toThrow(
      /not associated with this session and is not the primary checkout/,
    );
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("pending");
    expect(existsSync(worker.childPath)).toBe(true);
    expect(existsSync(join(parent.path, "feature.ts"))).toBe(false);

    // The refusals left the retained result decidable once this session registers the root.
    (ctx.sessionEntries as PiSessionEntry[]).length = 0;
    registerRoot(parent.path);
    const text = await call({ action: "integrate", id: worker.integrationId });
    expect(text).toContain("integrated:");
    expect(await readFile(join(parent.path, "feature.ts"), "utf8")).toBe("child work\n");
  });

  it("refuses a managed root session deciding another workspace's integration", async () => {
    await start();
    const worker = await retainedWorker();
    const other = await createRootWorkspace({ ...fixture.context(), name: "other-parent" });
    await start(other.path, "session-other");
    const before = await parentFacts();

    await expect(call({ action: "integrate", id: worker.integrationId })).rejects.toThrow(
      /workspace|belongs|untouched/i,
    );

    expect(await parentFacts()).toEqual(before);
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("pending");
    expect(existsSync(worker.childPath)).toBe(true);
  });

  it("is not registered in a delegated child session", async () => {
    const previous = process.env.GENTLE_PI_AGENTS_CHILD;
    process.env.GENTLE_PI_AGENTS_CHILD = "1";
    try {
      await start();
      expect(pi.tools.has(TOOL)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
      else process.env.GENTLE_PI_AGENTS_CHILD = previous;
    }
  });
});
