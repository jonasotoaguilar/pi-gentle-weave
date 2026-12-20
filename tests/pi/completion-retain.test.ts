import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import type { PiNotice, PiToolInfo } from "../../lib/api.ts";
import { childPlans } from "../../lib/cleanup/children.ts";
import { interceptDelegation } from "../../lib/delegation.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { discardRetained, integrateRetained } from "../../lib/reconcile/index.ts";
import { acquireParentLockAsync } from "../../lib/reconcile/lock.ts";
import { loadChangesetRecord } from "../../lib/reconcile/store.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { commitAll, git, tryGit, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

const RUN_TOOL = "subagent_run";
const CONTINUE_TOOL = "subagent_continue";
const BACKGROUND_RESULT = "gentle-agents.result";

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
}

beforeEach(async () => {
  fixture = await setupLifecycle();
  await writeFileAt(fixture.repo, "src.ts", "base source\n");
  await writeFileAt(fixture.repo, "docs.md", "base docs\n");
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

/** The delegation surface as Pi reports installed tools: names and a JSON-schema parameter map. */
const PI_TOOLS: PiToolInfo[] = SHELL_TOOLS.map((tool) => ({
  name: tool.name,
  parameters: {
    type: "object",
    properties: Object.fromEntries(
      (tool.parameters ?? []).map((name) => [name, { type: "string" }]),
    ),
  },
}));

/** Install the extension on the fake host and bind it to the parent workspace's session. */
async function start(settings: unknown = {}): Promise<void> {
  pi = createFakePi({ settings, tools: PI_TOOLS });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  ctx = createFakeContext({ cwd: parent.path, recordedCwd: parent.path });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  expect(installed.state()?.binding.kind).toBe("managed");
}

/** Launch one managed agent through the intercepted tool call and return its child workspace. */
async function launch(agent: string, taskId: string): Promise<Companion> {
  counter += 1;
  const input: Record<string, unknown> = { agent, task: "implement" };
  const blocked = await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: RUN_TOOL, toolCallId: `launch-${counter}`, input },
    ctx,
  );
  expect(blocked).toBeUndefined();
  const delegation = fixture.registry.delegations.list({ parentWorkspaceId: parent.id }).at(-1);
  if (delegation === undefined) throw new Error("expected one delegation");
  fixture.registry.delegations.attachTask(delegation.id, taskId);
  const child =
    delegation.childWorkspaceId === null
      ? null
      : fixture.registry.workspaces.get(delegation.childWorkspaceId);
  if (child === null) throw new Error("expected one child workspace");
  return { delegationId: delegation.id, childWorkspaceId: child.id, childPath: child.path };
}

function blockOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> } | undefined)?.content ?? [];
  const text = content.at(-1)?.text;
  if (text === undefined) {
    throw new Error(`expected a completion block, received ${JSON.stringify(result)}`);
  }
  return text;
}

/** Text of the replacement message a background completion produced. */
function messageTextOf(result: unknown): string {
  const content = (result as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (typeof content !== "string") {
    throw new Error(`expected a replacement message, received ${JSON.stringify(result)}`);
  }
  return content;
}

/** The foreground result event of one delegation, as Pi delivers it. */
function resultEvent(toolCallId: string, taskId: string, status: string) {
  return {
    type: "tool_result",
    toolName: RUN_TOOL,
    toolCallId,
    input: {},
    content: [{ type: "text", text: "Subagent worker finished." }],
    details: { gentleAgents: { taskId, status } },
    isError: status !== "completed",
  };
}

/** The background completion message of one delegation, as Gentle Shell emits it. */
function backgroundEvent(timestamp: number, taskId: string, status: string) {
  return {
    type: "message_end",
    message: {
      role: "custom",
      customType: BACKGROUND_RESULT,
      content: "Subagent worker finished.",
      display: true,
      timestamp,
      details: { gentleAgents: { taskId, status } },
    },
  };
}

/** Deliver the foreground result of a delegation and return the block the parent model reads. */
async function complete(
  taskId: string,
  status: string,
  toolCallId = `result-${++counter}`,
): Promise<string> {
  return blockOf(await pi.fire("tool_result", resultEvent(toolCallId, taskId, status), ctx));
}

/** Deliver the background result message of a delegation and return its replacement content. */
async function backgroundComplete(
  taskId: string,
  status: string,
  timestamp: number,
): Promise<string> {
  return messageTextOf(
    await pi.fire("message_end", backgroundEvent(timestamp, taskId, status), ctx),
  );
}

/** Everything about the parent worktree that a completion must never change. */
async function parentFacts(): Promise<{ status: string; head: string; source: string }> {
  return {
    status: (await git(parent.path, ["status", "--porcelain=v2"])).trimEnd(),
    head: (await git(parent.path, ["rev-parse", "HEAD"])).trim(),
    source: await readFile(join(parent.path, "src.ts"), "utf8"),
  };
}

async function integrationFor(childWorkspaceId: string) {
  return fixture.registry.integrations.listForWorkspace(childWorkspaceId);
}

/** The private ref a retained result is pinned on; it names the integration. */
function changesetRef(integrationId: string): string {
  return `refs/pi-workspaces/changesets/${integrationId}`;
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

/** Every integration row of the registry, oldest first per workspace. */
function integrationRows() {
  return fixture.registry.workspaces
    .list()
    .flatMap((workspace) => fixture.registry.integrations.listForWorkspace(workspace.id));
}

/**
 * Everything a refused continuation must leave exactly as it was.
 *
 * The retained-state rows are read back from the registry, the parent's HEAD, tree, status and
 * worktree list from Git, and each named child directory plus the target of each changeset pin
 * from the repository. The database files are not compared byte for byte: every tool call,
 * refused or not, renews the session's writer lease, so the registry legitimately gains that one
 * heartbeat page.
 */
async function noWriteFacts(input: {
  children: readonly string[];
  integrations: readonly string[];
}) {
  return {
    delegations: fixture.registry.delegations.list(),
    workspaces: fixture.registry.workspaces.list(),
    integrations: integrationRows(),
    parent: {
      head: (await git(parent.path, ["rev-parse", "HEAD"])).trim(),
      tree: (await git(parent.path, ["rev-parse", "HEAD^{tree}"])).trim(),
      status: (await git(parent.path, ["status", "--porcelain=v2"])).trimEnd(),
      worktrees: await git(parent.path, ["worktree", "list", "--porcelain"]),
    },
    children: input.children.map((path) => [path, existsSync(path)] as const),
    refs: await Promise.all(
      input.integrations.map(
        async (id) => [changesetRef(id), await refTarget(changesetRef(id))] as const,
      ),
    ),
  };
}

/**
 * `noWriteFacts` with the mark columns blanked for the delegations a non-strict batch accepts:
 * re-marking one of them `running` writes only those two columns of that one row. Every other
 * delegation, the refused one included, is compared exactly as it was.
 */
function withoutWrittenMarks(
  facts: Awaited<ReturnType<typeof noWriteFacts>>,
  written: readonly string[],
) {
  return {
    ...facts,
    delegations: facts.delegations.map((delegation) => {
      if (!written.includes(delegation.id)) return delegation;
      const { executionStatus: _status, updatedAt: _at, ...row } = delegation;
      return row;
    }),
  };
}

/**
 * Delete one workspace row, as a lost or repaired registry does.
 *
 * The delegation's `child_workspace_id` is `ON DELETE SET NULL`, so this is exactly the state that
 * leaves a retained result recorded while the child worktree it names is no longer registered.
 */
function deleteWorkspaceRow(workspaceId: string): void {
  const db = new DatabaseSync(fixture.registry.dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.prepare("DELETE FROM workspaces WHERE id = ?").run(workspaceId);
  } finally {
    db.close();
  }
}

/**
 * Delete one integration row, as a lost or repaired registry does.
 *
 * The retained changeset record and the pin under `refs/pi-workspaces/changesets/` stay on disk:
 * only the row that named them is gone, so the retained data outlives the row that recorded it.
 */
function deleteIntegrationRow(integrationId: string): void {
  const db = new DatabaseSync(fixture.registry.dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.prepare("DELETE FROM integrations WHERE id = ?").run(integrationId);
  } finally {
    db.close();
  }
}

describe("completion retention", () => {
  it("retains a foreground worker result and never touches the parent worktree", async () => {
    await start();
    const child = await launch("worker", "task-1");
    await writeFileAt(child.childPath, "src.ts", "worker source\n");
    await writeFileAt(child.childPath, "added.ts", "new file\n");
    const before = await parentFacts();

    const block = await complete("task-1", "completed");

    const integrations = await integrationFor(child.childWorkspaceId);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("pending");
    const id = integrations[0]?.id ?? "missing integration id";
    expect(block).toBe(
      `pi-workspaces: candidate changes ${id} in isolated worktree ${child.childPath}.`,
    );
    expect(block).not.toContain("execution status");
    expect(block).not.toContain(parent.path);
    expect(block).not.toContain("added.ts");
    expect(block).not.toContain("src.ts");
    expect(block).not.toContain("inspect");
    expect(block).not.toContain("worker_reconcile");
    const record = await loadChangesetRecord(fixture.stateDir, integrations[0]?.id ?? "");
    expect([...(record?.descriptor.changes.map((change) => change.path) ?? [])].sort()).toEqual([
      "added.ts",
      "src.ts",
    ]);

    expect(await parentFacts()).toEqual(before);
    expect(existsSync(child.childPath)).toBe(true);
    expect(fixture.registry.delegations.get(child.delegationId)?.integrationStatus).toBe("pending");
  });

  it("retains a background worker result and leads the replacement message with the integration block", async () => {
    await start();
    const child = await launch("worker", "task-2");
    await writeFileAt(child.childPath, "docs.md", "worker docs\n");
    const before = await parentFacts();

    const content = await backgroundComplete("task-2", "completed", 1_700_000_000_000);

    const integrations = await integrationFor(child.childWorkspaceId);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("pending");
    const id = integrations[0]?.id ?? "missing integration id";
    const block = `pi-workspaces: candidate changes ${id} in isolated worktree ${child.childPath}.`;
    // Leading line: the collapsed Agent answer card previews only the first rows, and the model
    // needs the id in the same turn as the result (a steered message lands after that turn).
    expect(content.startsWith(`${block}\n`)).toBe(true);
    expect(content).toContain("Subagent worker finished.");
    expect(
      pi.sentMessages.filter((message) => message.customType === "pi-workspaces.integration"),
    ).toHaveLength(0);
    expect(content).not.toContain("execution status");
    expect(content).not.toContain("docs.md");
    expect(await parentFacts()).toEqual(before);
  });

  it.each(["failed", "cancelled"] as const)(
    "retains the changes of a %s worker instead of dropping them",
    async (status) => {
      await start();
      const child = await launch("worker", `task-${status}`);
      await writeFileAt(child.childPath, "src.ts", `worker source after ${status}\n`);
      const before = await parentFacts();

      const block = await complete(`task-${status}`, status);

      expect(block).toContain("pi-workspaces: candidate changes ");
      expect(block).toContain(child.childPath);
      expect(block).not.toContain("candidate_changes");
      expect(block).not.toContain("execution status");
      const integrations = await integrationFor(child.childWorkspaceId);
      expect(integrations).toHaveLength(1);
      expect(integrations[0]?.status).toBe("pending");
      expect(await parentFacts()).toEqual(before);
    },
  );

  it("removes the child and creates no record when the delta is empty", async () => {
    await start();
    const child = await launch("worker", "task-3");

    const block = await complete("task-3", "completed");

    expect(block).toBe(
      "pi-workspaces: the worker finished with no changes; isolated worktree removed.",
    );
    expect(block).not.toContain(parent.path);
    expect(block).not.toContain(child.childPath);
    expect(block).not.toContain("worker_reconcile");
    expect(block).not.toContain("candidate_changes");
    expect(await integrationFor(child.childWorkspaceId)).toHaveLength(0);
    expect(existsSync(child.childPath)).toBe(false);
    expect(fixture.registry.workspaces.get(child.childWorkspaceId)?.lifecycle).toBe("archived");
  });

  it("retains the changes of a partial worker and returns the candidate notice", async () => {
    await start();
    const child = await launch("worker", "task-partial");
    await writeFileAt(child.childPath, "src.ts", "partial worker source\n");
    await writeFileAt(child.childPath, "added.ts", "partial new file\n");

    const block = await complete("task-partial", "partial");

    const integrations = await integrationFor(child.childWorkspaceId);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("pending");
    const id = integrations[0]?.id ?? "missing integration id";
    expect(block).toContain(
      `pi-workspaces: candidate changes ${id} in isolated worktree ${child.childPath}.`,
    );
    expect(block).not.toContain("candidate_changes");
    expect(existsSync(child.childPath)).toBe(true);
    expect(fixture.registry.delegations.get(child.delegationId)?.integrationStatus).toBe("pending");
  });

  it("retains committed changes with a clean working tree instead of reporting no changes", async () => {
    await start();
    const child = await launch("worker", "task-committed");
    await writeFileAt(child.childPath, "src.ts", "committed worker source\n");
    await writeFileAt(child.childPath, "added.ts", "committed new file\n");
    await commitAll(child.childPath, "worker commit");
    expect((await git(child.childPath, ["status", "--porcelain"])).trim()).toBe("");

    const block = await complete("task-committed", "completed");

    const integrations = await integrationFor(child.childWorkspaceId);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("pending");
    const id = integrations[0]?.id ?? "missing integration id";
    expect(block).toContain(
      `pi-workspaces: candidate changes ${id} in isolated worktree ${child.childPath}.`,
    );
    expect(block).not.toContain("finished with no changes");
    expect(existsSync(child.childPath)).toBe(true);
    const record = await loadChangesetRecord(fixture.stateDir, id);
    expect([...(record?.descriptor.changes.map((change) => change.path) ?? [])].sort()).toEqual([
      "added.ts",
      "src.ts",
    ]);
    // The parent worktree is untouched until the candidate is integrated.
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("base source\n");

    // The retained committed candidate can still be applied afterwards.
    const merged = await integrateRetained({
      registry: fixture.registry,
      config: fixture.config,
      integrationId: id,
      stateDir: fixture.stateDir,
      lockDir: fixture.stateDir,
    });
    expect(merged.refusedReason).toBeNull();
    expect(merged.status).toBe("merged");
    expect(merged.applied).toBe(true);
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("committed worker source\n");
    expect(await readFile(join(parent.path, "added.ts"), "utf8")).toBe("committed new file\n");
  });

  it.each(["completed", "partial"] as const)(
    "returns the candidate notice when a continued %s completion reuses the retained worktree",
    async (status) => {
      await start();
      const child = await launch("worker", "task-reused");
      await writeFileAt(child.childPath, "src.ts", "first pass\n");
      const parentBefore = await parentFacts();
      const firstBlock = await complete("task-reused", "completed");
      const first = await integrationFor(child.childWorkspaceId);
      expect(first).toHaveLength(1);
      expect(firstBlock).toContain(`candidate changes ${first[0]?.id ?? "missing"}`);

      await pi.fire(
        "tool_call",
        {
          type: "tool_call",
          toolName: CONTINUE_TOOL,
          toolCallId: "continue-reused",
          input: { task_id: "task-reused", prompt: "confirm the same workspace" },
        },
        ctx,
      );
      // No new edits: the continued worker reuses the candidate worktree holding the first pass.
      const block = await complete("task-reused", status);

      const integrations = await integrationFor(child.childWorkspaceId);
      const pending = integrations.filter((integration) => integration.status === "pending");
      expect(pending).toHaveLength(1);
      expect(block).toContain(
        `pi-workspaces: candidate changes ${pending[0]?.id ?? "missing integration id"} in isolated worktree ${child.childPath}.`,
      );
      expect(block).not.toContain("finished with no changes");
      expect(existsSync(child.childPath)).toBe(true);
      expect(await parentFacts()).toEqual(parentBefore);
    },
  );

  it("leaves a verify launch and completion untouched with no plugin records", async () => {
    await start();
    const before = await parentFacts();
    const input: Record<string, unknown> = { agent: "verify", task: "verify", mode: "task" };
    const blocked = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: RUN_TOOL, toolCallId: "verify-launch", input },
      ctx,
    );
    expect(blocked).toBeUndefined();
    expect(input).toEqual({ agent: "verify", task: "verify", mode: "task" });
    expect(fixture.registry.delegations.list()).toHaveLength(0);
    expect(fixture.registry.workspaces.list({ kind: "verify" })).toHaveLength(0);

    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "verify-launch",
        input,
        content: [{ type: "text", text: "Subagent verify finished." }],
        details: { gentleAgents: { taskId: "task-verify", status: "completed" } },
        isError: false,
      },
      ctx,
    );

    expect(result).toBeUndefined();
    expect(integrationRows()).toHaveLength(0);
    expect(await parentFacts()).toEqual(before);
  });

  it("creates one record for a duplicated completion event", async () => {
    await start();
    const child = await launch("worker", "task-6");
    await writeFileAt(child.childPath, "src.ts", "worker source\n");

    await complete("task-6", "completed", "result-duplicate");
    const second = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: RUN_TOOL,
        toolCallId: "result-duplicate",
        input: {},
        content: [{ type: "text", text: "Subagent worker finished." }],
        details: { gentleAgents: { taskId: "task-6", status: "completed" } },
        isError: false,
      },
      ctx,
    );

    expect(second).toBeUndefined();
    expect(await integrationFor(child.childWorkspaceId)).toHaveLength(1);
    expect(existsSync(child.childPath)).toBe(true);
  });

  it("supersedes the retained changeset when a continued worker completes again", async () => {
    await start();
    const child = await launch("worker", "task-7");
    await writeFileAt(child.childPath, "src.ts", "first pass\n");
    await complete("task-7", "completed");

    const first = await integrationFor(child.childWorkspaceId);
    expect(first).toHaveLength(1);
    const firstId = first[0]?.id ?? "";

    await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: CONTINUE_TOOL,
        toolCallId: "continue-1",
        input: { task_id: "task-7", prompt: "fix the defect in the same workspace" },
      },
      ctx,
    );
    await writeFileAt(child.childPath, "docs.md", "second pass\n");
    const block = await complete("task-7", "completed");

    const integrations = await integrationFor(child.childWorkspaceId);
    const undecided = integrations.filter((integration) => integration.status === "pending");
    expect(undecided).toHaveLength(1);
    const pending = undecided[0];
    expect(pending?.id).not.toBe(firstId);
    expect(pending?.status).toBe("pending");
    expect(fixture.registry.integrations.get(firstId)?.status).toBe("discarded");
    expect(fixture.registry.delegations.get(child.delegationId)?.integrationStatus).toBe("pending");
    expect(await loadChangesetRecord(fixture.stateDir, firstId)).toBeNull();
    expect(block).toContain(pending?.id ?? "missing integration id");
    expect(existsSync(child.childPath)).toBe(true);
  });

  it.each([true, false])("retains the same way when strict mode is %s", async (strict) => {
    await start({ piWorkspaces: { strict } });
    const child = await launch("worker", `task-strict-${strict}`);
    await writeFileAt(child.childPath, "src.ts", "worker source\n");

    const block = await complete(`task-strict-${strict}`, "completed");

    expect(block).not.toContain("candidate_changes");
    expect(await integrationFor(child.childWorkspaceId)).toHaveLength(1);
  });
});

describe("continuing a retained worker", () => {
  /**
   * Launch a worker, retain one change and return the retained state of the delegation, including
   * the identity of the completion event that retained it (to replay that exact event).
   */
  async function retainedWorker(
    taskId: string,
  ): Promise<Companion & { integrationId: string; eventKey: string }> {
    const child = await launch("worker", taskId);
    await writeFileAt(child.childPath, "src.ts", `${taskId} first pass\n`);
    const eventKey = `result-${++counter}`;
    await complete(taskId, "completed", eventKey);
    const pending = (await integrationFor(child.childWorkspaceId)).find(
      (integration) => integration.status === "pending",
    );
    if (pending === undefined) throw new Error("expected one retained integration");
    return { ...child, integrationId: pending.id, eventKey };
  }

  /** The decision options the parent's `candidate_changes` tool passes for one integration. */
  function decisionOptions(integrationId: string) {
    return {
      registry: fixture.registry,
      config: fixture.config,
      integrationId,
      stateDir: fixture.stateDir,
      lockDir: fixture.stateDir,
    };
  }

  /** Issue a continuation exactly as the model writes it, and return the input it left behind. */
  async function cont(taskId: string, prompt = "fix the defect in the same workspace") {
    const input: Record<string, unknown> = { task_id: taskId, prompt };
    const result = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: CONTINUE_TOOL,
        toolCallId: `continue-${++counter}`,
        input,
      },
      ctx,
    );
    return { input, result };
  }

  /**
   * Issue continuations through the same intercept path, with `interleave` awaited between their
   * pre-lock checks and the parent lock. Nothing else about the call differs from `cont`.
   */
  async function contWithGap(
    taskIds: readonly string[],
    interleave: () => Promise<void>,
    report?: (notice: PiNotice) => void,
  ) {
    const entries = taskIds.map((taskId) => ({
      task_id: taskId,
      prompt: "fix the defect in the same workspace",
    }));
    const toolInput = entries.length === 1 ? (entries[0] ?? {}) : entries;
    const state = installed?.state() ?? null;
    if (state === null) throw new Error("expected an installed extension state");
    const result = await interceptDelegation({
      state,
      toolName: CONTINUE_TOOL,
      toolInput,
      beforeClaimContinuations: interleave,
      ...(report === undefined ? {} : { report }),
    });
    return { input: toolInput, result };
  }

  /** Run the `candidate_changes` tool the way the parent model does. */
  async function reconcile(params: Record<string, unknown>): Promise<string> {
    const tool = pi.tools.get("candidate_changes");
    if (tool === undefined) throw new Error("candidate_changes is not registered");
    const result = await tool.execute(`reconcile-${++counter}`, params, undefined, undefined, ctx);
    return result.content
      .map((item) =>
        typeof item === "object" && item !== null && "text" in item
          ? String((item as { text: unknown }).text)
          : "",
      )
      .join("\n");
  }

  function executionOf(delegationId: string): string | undefined {
    return fixture.registry.delegations.get(delegationId)?.executionStatus;
  }

  async function planFor(workspaceId: string) {
    const plans = await childPlans({
      registry: fixture.registry,
      repositoryId: parent.repositoryId,
      currentWorkspaceId: null,
      counted: null,
    });
    return plans.find((plan) => plan.workspaceId === workspaceId);
  }

  /** One tool call carrying several continuation entries, as a same-message batch. */
  async function batch(taskIds: readonly string[]) {
    const input = taskIds.map((taskId) => ({
      task_id: taskId,
      prompt: "fix the defect in the same workspace",
    }));
    const written = JSON.stringify(input);
    const result = await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: CONTINUE_TOOL,
        toolCallId: `continue-batch-${++counter}`,
        input,
      },
      ctx,
    );
    return { input, written, result };
  }

  it("runs the delegation again and supersedes the retained changeset on the next completion", async () => {
    await start();
    const worker = await retainedWorker("task-8");
    const written = JSON.stringify({
      task_id: "task-8",
      prompt: "fix the defect in the same workspace",
    });

    const { input, result } = await cont("task-8");

    expect(result).toBeUndefined();
    expect(JSON.stringify(input)).toBe(written);
    expect(executionOf(worker.delegationId)).toBe("running");

    await writeFileAt(worker.childPath, "docs.md", "second pass\n");
    const block = await complete("task-8", "completed");

    expect(executionOf(worker.delegationId)).toBe("succeeded");
    const integrations = await integrationFor(worker.childWorkspaceId);
    const pending = integrations.filter((integration) => integration.status === "pending");
    expect(pending).toHaveLength(1);
    const current = pending[0];
    expect(current?.id).not.toBe(worker.integrationId);
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("discarded");
    expect(block).toContain(current?.id ?? "missing integration id");
    expect(existsSync(worker.childPath)).toBe(true);
  });

  it("writes nothing when a completion event it already handled is replayed", async () => {
    await start();
    const worker = await retainedWorker("task-24");
    const retained = await integrationFor(worker.childWorkspaceId);
    await cont("task-24");
    expect(executionOf(worker.delegationId)).toBe("running");

    // The exact event that produced the retained changeset is delivered again: it was already
    // handled, so it must not write the native status back over the continued attempt.
    const replay = await pi.fire(
      "tool_result",
      resultEvent(worker.eventKey, "task-24", "completed"),
      ctx,
    );

    expect(replay).toBeUndefined();
    expect(executionOf(worker.delegationId)).toBe("running");
    expect(await integrationFor(worker.childWorkspaceId)).toEqual(retained);
    expect(fixture.registry.delegations.get(worker.delegationId)?.integrationStatus).toBe(
      "pending",
    );

    const integrated = await integrateRetained(decisionOptions(worker.integrationId));
    expect(integrated.refusedReason).toContain("still running");
    expect(integrated.removedPath).toBeNull();
    const discarded = await discardRetained(decisionOptions(worker.integrationId));
    expect(discarded.refusedReason).toContain("still running");
    expect(discarded.removedPath).toBeNull();

    expect(existsSync(worker.childPath)).toBe(true);
    expect(await integrationFor(worker.childWorkspaceId)).toEqual(retained);
    expect(executionOf(worker.delegationId)).toBe("running");
  });

  it("leaves the newer completion untouched when the first event is replayed later", async () => {
    await start();
    const worker = await retainedWorker("task-25");
    await cont("task-25");
    await writeFileAt(worker.childPath, "docs.md", "second pass\n");
    await complete("task-25", "completed");

    const afterSecond = await integrationFor(worker.childWorkspaceId);
    const pending = afterSecond.filter((integration) => integration.status === "pending");
    expect(pending).toHaveLength(1);
    expect(afterSecond.find((integration) => integration.id === worker.integrationId)?.status).toBe(
      "discarded",
    );

    const replay = await pi.fire(
      "tool_result",
      resultEvent(worker.eventKey, "task-25", "completed"),
      ctx,
    );

    expect(replay).toBeUndefined();
    expect(await integrationFor(worker.childWorkspaceId)).toEqual(afterSecond);
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    expect(fixture.registry.delegations.get(worker.delegationId)?.integrationStatus).toBe(
      "pending",
    );
    expect(existsSync(worker.childPath)).toBe(true);
  });

  it("reports the retained child as in flight while the continuation runs", async () => {
    await start();
    const worker = await retainedWorker("task-11");
    const before = await planFor(worker.childWorkspaceId);
    expect(before?.removable).toBe(false);
    expect(before?.reasons.join(" ")).toContain("not resolved yet");
    expect(before?.reasons.join(" ")).not.toContain("still running");

    await cont("task-11");

    const after = await planFor(worker.childWorkspaceId);
    expect(after?.removable).toBe(false);
    expect(after?.reasons.join(" ")).toContain("its agent is still running");
  });

  it("refuses to resume a retained child whose directory is gone", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-12");
    await rm(worker.childPath, { recursive: true, force: true });
    const before = executionOf(worker.delegationId);

    const { input, result } = await cont("task-12");

    expect(result).toMatchObject({ block: true });
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain(worker.childPath);
    expect(reason).toContain("nothing was changed");
    expect(input).toEqual({ task_id: "task-12", prompt: "fix the defect in the same workspace" });
    expect(executionOf(worker.delegationId)).toBe(before);
    expect(existsSync(worker.childPath)).toBe(false);
  });

  it("refuses to resume a retained child whose record is archived", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-13");
    fixture.registry.workspaces.setLifecycle(worker.childWorkspaceId, "archived");
    const before = executionOf(worker.delegationId);

    const { result } = await cont("task-13");

    expect(result).toMatchObject({ block: true });
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain(worker.childPath);
    expect(reason).toContain("archived");
    expect(reason).toContain("nothing was changed");
    expect(executionOf(worker.delegationId)).toBe(before);
  });

  it("refuses to resume a retained worker whose child row is gone", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-26");
    deleteWorkspaceRow(worker.childWorkspaceId);
    const before = executionOf(worker.delegationId);

    const { input, result } = await cont("task-26");

    expect(result).toMatchObject({ block: true });
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain("no longer registered");
    expect(reason).toContain("nothing was changed");
    expect(input).toEqual({ task_id: "task-26", prompt: "fix the defect in the same workspace" });
    expect(executionOf(worker.delegationId)).toBe(before);
    expect(fixture.registry.delegations.get(worker.delegationId)?.integrationStatus).toBe(
      "pending",
    );
  });

  it("warns about the missing child row and changes nothing when strict mode is off", async () => {
    await start({ piWorkspaces: { strict: false } });
    const worker = await retainedWorker("task-27");
    deleteWorkspaceRow(worker.childWorkspaceId);
    const before = executionOf(worker.delegationId);

    const { input, result } = await cont("task-27");

    expect(result).toBeUndefined();
    expect(input).toEqual({ task_id: "task-27", prompt: "fix the defect in the same workspace" });
    expect(ctx.notifications.map((notice) => notice.message).join("\n")).toContain(
      "no longer registered",
    );
    expect(executionOf(worker.delegationId)).toBe(before);
    expect(fixture.registry.delegations.get(worker.delegationId)?.integrationStatus).toBe(
      "pending",
    );
  });

  it("leaves a decided delegation whose child row is gone untouched", async () => {
    await start();
    const worker = await retainedWorker("task-28");
    await integrateRetained(decisionOptions(worker.integrationId));
    deleteWorkspaceRow(worker.childWorkspaceId);
    const before = executionOf(worker.delegationId);

    const { input, result } = await cont("task-28");

    expect(result).toBeUndefined();
    expect(input).toEqual({ task_id: "task-28", prompt: "fix the defect in the same workspace" });
    expect(executionOf(worker.delegationId)).toBe(before);
  });

  it("leaves a delegation that never had an isolated child untouched", async () => {
    await start();
    const delegation = fixture.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    fixture.registry.delegations.attachTask(delegation.id, "task-29");
    const before = executionOf(delegation.id);

    const { input, result } = await cont("task-29");

    expect(result).toBeUndefined();
    expect(input).toEqual({ task_id: "task-29", prompt: "fix the defect in the same workspace" });
    expect(executionOf(delegation.id)).toBe(before);
    expect(fixture.registry.delegations.get(delegation.id)?.integrationStatus).toBe(
      "not_applicable",
    );
  });

  it("refuses a continuation while a decision holds the parent lock, and the merge completes", async () => {
    await start();
    const worker = await retainedWorker("task-30");
    const lock = await acquireParentLockAsync(fixture.stateDir, parent.id);
    let blocked: unknown;
    try {
      blocked = (await cont("task-30")).result;
    } finally {
      lock.release();
    }

    expect(blocked).toMatchObject({ block: true });
    const reason = (blocked as { reason: string }).reason;
    expect(reason).toContain("another operation");
    expect(reason).toContain("nothing was changed");
    expect(reason).not.toContain("reconciliation");
    expect(reason).not.toContain("interrupted");
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    expect(existsSync(worker.childPath)).toBe(true);
    expect(await refExists(changesetRef(worker.integrationId))).toBe(true);

    const merged = await integrateRetained(decisionOptions(worker.integrationId));

    expect(merged.status).toBe("merged");
    expect(merged.applied).toBe(true);
    expect(merged.removedPath).toBe(worker.childPath);
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("task-30 first pass\n");
  });

  it("refuses a continuation while its own integration is being published", async () => {
    await start();
    const worker = await retainedWorker("task-31");
    fixture.registry.integrations.setStatus(worker.integrationId, "integrating");
    fixture.registry.delegations.setIntegrationStatus(worker.delegationId, "integrating");

    const { input, result } = await cont("task-31");

    expect(result).toMatchObject({ block: true });
    const staleReason = (result as { reason: string }).reason;
    // The claim is all the row proves: the message reports it and the possibilities it leaves,
    // never which one happened, and it promises the retry only while the data is intact.
    expect(staleReason).toContain(`integration ${worker.integrationId}`);
    expect(staleReason).toContain("marked integrating");
    expect(staleReason).toContain("may still be running");
    expect(staleReason).toContain("may have been interrupted");
    expect(staleReason).toContain("Nothing was changed");
    expect(staleReason).toContain("Repeat the continuation");
    expect(staleReason).toContain("candidate_changes");
    expect(staleReason).toContain("resolves the mark only when the retained data is still intact");
    expect(staleReason).toContain("child-changed");
    expect(staleReason).not.toContain("settles it");
    expect(staleReason).not.toContain("an earlier decision");
    expect(staleReason).not.toContain("while it was waiting");
    expect(input).toEqual({ task_id: "task-31", prompt: "fix the defect in the same workspace" });
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    expect(existsSync(worker.childPath)).toBe(true);
    expect(await refExists(changesetRef(worker.integrationId))).toBe(true);

    // Nothing was published by the continuation: the retained result still integrates.
    fixture.registry.integrations.setStatus(worker.integrationId, "pending");
    fixture.registry.delegations.setIntegrationStatus(worker.delegationId, "pending");
    const merged = await integrateRetained(decisionOptions(worker.integrationId));
    expect(merged.status).toBe("merged");
  });

  it("reports a decided integration even when its pin still exists", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-decided-row");
    const { result } = await contWithGap(["task-decided-row"], async () => {
      fixture.registry.integrations.setStatus(worker.integrationId, "merged");
    });
    expect(result).toMatchObject({ block: true, reason: expect.stringContaining("merged") });
    const reason = (result as { reason: string }).reason;
    // The row says decided, not gone: the intact pin is not evidence of a missing changeset.
    expect(reason).toContain("its retained result was already merged");
    expect(reason).not.toContain("changeset is gone");
    expect(reason).not.toContain("no longer there");
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    expect(existsSync(worker.childPath)).toBe(true);
    expect(await refExists(changesetRef(worker.integrationId))).toBe(true);
  });

  it("refuses a continuation whose retained pin cannot be verified, and changes nothing", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-pin-unverified");
    const snapshot = await noWriteFacts({
      children: [worker.childPath],
      integrations: [worker.integrationId],
    });
    const pathBefore = process.env.PATH;
    let result: unknown;
    try {
      // Git is the only thing the critical section spawns, so a PATH without it leaves the pin
      // unverifiable without touching the repo, the child or the machine's configuration.
      process.env.PATH = fixture.root;
      result = (await cont("task-pin-unverified")).result;
    } finally {
      // An absent PATH is restored as absent: assigning `undefined` would store the string.
      if (pathBefore === undefined) delete process.env.PATH;
      else process.env.PATH = pathBefore;
    }

    expect(result).toMatchObject({ block: true });
    const reason = (result as { reason: string }).reason;
    // Fail closed on the probe, never report its failure as a missing changeset.
    expect(reason).toContain("could not be verified");
    expect(reason).toContain("ENOENT");
    expect(reason).toContain("nothing was changed");
    expect(reason).not.toContain("no longer there");
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    expect(
      await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      }),
    ).toEqual(snapshot);
  });

  it("refuses a continuation of a delegation recorded as queued", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-queued");
    fixture.registry.delegations.setExecutionStatus(worker.delegationId, "queued");
    const snapshot = await noWriteFacts({
      children: [worker.childPath],
      integrations: [worker.integrationId],
    });

    const { input, result } = await cont("task-queued");

    expect(result).toMatchObject({ block: true });
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain("recorded as queued");
    expect(reason).toContain("nothing was changed");
    expect(input).toEqual({
      task_id: "task-queued",
      prompt: "fix the defect in the same workspace",
    });
    expect(executionOf(worker.delegationId)).toBe("queued");
    expect(
      await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      }),
    ).toEqual(snapshot);
  });

  it("recovers a delegation an abandoned continuation left running in strict mode", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-abandoned");
    expect((await cont("task-abandoned")).result).toBeUndefined();
    expect(executionOf(worker.delegationId)).toBe("running");

    // The attempt is abandoned: it never reports a terminal result. Repeating the continuation is
    // the documented recovery path, and it is idempotent over the running mark.
    const { input, result } = await cont("task-abandoned");

    expect(result).toBeUndefined();
    expect(input).toEqual({
      task_id: "task-abandoned",
      prompt: "fix the defect in the same workspace",
    });
    expect(executionOf(worker.delegationId)).toBe("running");
    expect(existsSync(worker.childPath)).toBe(true);
    expect(await refExists(changesetRef(worker.integrationId))).toBe(true);

    // The recovered attempt then finishes: the delegation leaves running and integrates.
    await writeFileAt(worker.childPath, "docs.md", "recovered pass\n");
    const block = await complete("task-abandoned", "completed");
    expect(block).toContain(worker.childPath);
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    const pending = (await integrationFor(worker.childWorkspaceId)).filter(
      (integration) => integration.status === "pending",
    );
    const current = pending[0];
    if (current === undefined) throw new Error("expected one pending integration");
    const merged = await integrateRetained(decisionOptions(current.id));
    expect(merged.status).toBe("merged");
    expect(merged.removedPath).toBe(worker.childPath);
  });

  it.each([true, false])(
    "accepts a second continuation that finds the first one running (strict: %s)",
    async (strict) => {
      await start({ piWorkspaces: { strict } });
      const worker = await retainedWorker("task-concurrent");

      // The first continuation completes inside the gap, before the second takes the lock: the
      // second therefore re-reads `running`, which is not a reason to refuse it.
      const notices: string[] = [];
      const { result } = await contWithGap(
        ["task-concurrent"],
        async () => {
          expect((await cont("task-concurrent")).result).toBeUndefined();
          expect(executionOf(worker.delegationId)).toBe("running");
        },
        (notice) => notices.push(notice.message),
      );

      expect(result).toBeNull();
      expect(notices).toEqual([]);
      expect(executionOf(worker.delegationId)).toBe("running");
      expect(existsSync(worker.childPath)).toBe(true);
      expect(await refExists(changesetRef(worker.integrationId))).toBe(true);
      expect(fixture.registry.delegations.get(worker.delegationId)?.integrationStatus).toBe(
        "pending",
      );
    },
  );

  it("refuses a continuation whose retained result was integrated before it took the lock", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-33");
    const before = executionOf(worker.delegationId);
    const outcomes: Array<Awaited<ReturnType<typeof integrateRetained>>> = [];
    let snapshot: Awaited<ReturnType<typeof noWriteFacts>> | null = null;

    const { input, result } = await contWithGap(["task-33"], async () => {
      outcomes.push(await integrateRetained(decisionOptions(worker.integrationId)));
      // The decision completed by the time the continuation reaches its locked re-read: every
      // fact below is what the refused call must leave exactly as it was.
      snapshot = await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      });
    });
    const [merged] = outcomes;

    // The decision ran first: child removed, pin dropped, and the parent really received the
    // result. The continuation must not mark the delegation running.
    expect(merged?.status).toBe("merged");
    expect(merged?.removedPath).toBe(worker.childPath);
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("task-33 first pass\n");
    expect(existsSync(worker.childPath)).toBe(false);
    expect(await refExists(changesetRef(worker.integrationId))).toBe(false);

    expect(result).toMatchObject({ block: true });
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain("nothing was changed");
    expect(reason).toContain("when it was re-read under the parent workspace's lock");
    expect(reason).toContain("its retained result was already merged");
    expect(reason).not.toContain("while it was waiting");
    expect(input).toEqual({ task_id: "task-33", prompt: "fix the defect in the same workspace" });
    expect(executionOf(worker.delegationId)).toBe(before);
    expect(executionOf(worker.delegationId)).not.toBe("running");
    expect(fixture.registry.delegations.get(worker.delegationId)?.integrationStatus).toBe("merged");
    expect(
      await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      }),
    ).toEqual(snapshot);
  });

  it("refuses a continuation whose retained result was discarded before it took the lock", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-34");
    const before = executionOf(worker.delegationId);
    const outcomes: Array<Awaited<ReturnType<typeof discardRetained>>> = [];
    let snapshot: Awaited<ReturnType<typeof noWriteFacts>> | null = null;

    const { input, result } = await contWithGap(["task-34"], async () => {
      outcomes.push(await discardRetained(decisionOptions(worker.integrationId)));
      snapshot = await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      });
    });
    const [dropped] = outcomes;

    expect(dropped?.status).toBe("discarded");
    expect(dropped?.removedPath).toBe(worker.childPath);
    expect(existsSync(worker.childPath)).toBe(false);
    expect(await refExists(changesetRef(worker.integrationId))).toBe(false);

    expect(result).toMatchObject({ block: true });
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain("nothing was changed");
    expect(reason).toContain("when it was re-read under the parent workspace's lock");
    expect(reason).toContain("its retained result was already discarded");
    expect(reason).not.toContain("while it was waiting");
    expect(input).toEqual({ task_id: "task-34", prompt: "fix the defect in the same workspace" });
    expect(executionOf(worker.delegationId)).toBe(before);
    expect(executionOf(worker.delegationId)).not.toBe("running");
    expect(
      await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      }),
    ).toEqual(snapshot);
  });

  it("refuses a continuation whose retained result was discarded through candidate_changes", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("task-35");
    const before = executionOf(worker.delegationId);
    let decided = "";
    let snapshot: Awaited<ReturnType<typeof noWriteFacts>> | null = null;

    const { input, result } = await contWithGap(["task-35"], async () => {
      decided = await reconcile({ action: "discard", id: worker.integrationId });
      snapshot = await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      });
    });

    expect(decided.toLowerCase()).toContain("discard");
    expect(existsSync(worker.childPath)).toBe(false);
    expect(await refExists(changesetRef(worker.integrationId))).toBe(false);

    expect(result).toMatchObject({ block: true });
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain("nothing was changed");
    expect(reason).toContain("when it was re-read under the parent workspace's lock");
    expect(reason).toContain("its retained result was already discarded");
    expect(reason).not.toContain("while it was waiting");
    expect(input).toEqual({ task_id: "task-35", prompt: "fix the defect in the same workspace" });
    expect(executionOf(worker.delegationId)).toBe(before);
    expect(executionOf(worker.delegationId)).not.toBe("running");
    expect(
      await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      }),
    ).toEqual(snapshot);
  });

  it("marks the continuation running when nothing was decided before it took the lock", async () => {
    await start();
    const worker = await retainedWorker("task-36");

    const { input, result } = await contWithGap(["task-36"], async () => {});

    expect(result).toBeNull();
    expect(input).toEqual({ task_id: "task-36", prompt: "fix the defect in the same workspace" });
    expect(executionOf(worker.delegationId)).toBe("running");
    expect(existsSync(worker.childPath)).toBe(true);
    expect(await refExists(changesetRef(worker.integrationId))).toBe(true);
    expect(fixture.registry.delegations.get(worker.delegationId)?.integrationStatus).toBe(
      "pending",
    );
  });

  it.each([{ strict: true }, { strict: false }])(
    "marks only the continuations a decision left valid (strict: $strict)",
    async ({ strict }) => {
      await start({ piWorkspaces: { strict } });
      const decided = await retainedWorker("task-37");
      const kept = await retainedWorker("task-38");
      const decidedBefore = executionOf(decided.delegationId);
      const keptBefore = executionOf(kept.delegationId);
      const notices: string[] = [];
      let snapshot: Awaited<ReturnType<typeof noWriteFacts>> | null = null;

      const { input, result } = await contWithGap(
        ["task-37", "task-38"],
        async () => {
          await discardRetained(decisionOptions(decided.integrationId));
          snapshot = await noWriteFacts({
            children: [decided.childPath, kept.childPath],
            integrations: [decided.integrationId, kept.integrationId],
          });
        },
        (notice) => notices.push(notice.message),
      );

      // The interleaved decision only invalidated the first entry of the batch.
      expect(existsSync(decided.childPath)).toBe(false);
      expect(existsSync(kept.childPath)).toBe(true);
      expect(Array.isArray(input)).toBe(true);
      expect((input as unknown[]).length).toBe(2);
      const after = await noWriteFacts({
        children: [decided.childPath, kept.childPath],
        integrations: [decided.integrationId, kept.integrationId],
      });
      if (snapshot === null) throw new Error("expected the interleave to take a snapshot");

      if (strict) {
        expect(result).toMatchObject({ block: true });
        const reason = (result as { reason: string }).reason;
        expect(reason).toContain("nothing was changed");
        expect(reason).toContain("its retained result was already discarded");
        expect(executionOf(decided.delegationId)).toBe(decidedBefore);
        expect(executionOf(kept.delegationId)).toBe(keptBefore);
        expect(executionOf(kept.delegationId)).not.toBe("running");
        // A strict block writes nothing at all, not even for the entry the decision left valid.
        expect(after).toEqual(snapshot);
        expect(notices).toEqual([]);
        return;
      }
      // Non-strict writes nothing for the refused entry and marks only the one the decision left
      // valid, which is where the batch's refused call is reported instead of blocked.
      expect(result).toBeNull();
      expect(executionOf(decided.delegationId)).toBe(decidedBefore);
      expect(executionOf(kept.delegationId)).toBe("running");
      // The only write of the accepted entry is its own execution mark; the refused row is
      // compared exactly as it was, `updatedAt` included.
      expect(withoutWrittenMarks(after, [kept.delegationId])).toEqual(
        withoutWrittenMarks(snapshot, [kept.delegationId]),
      );
      const warning = notices.join("\n");
      expect(warning).toContain("pi-workspaces:");
      expect(warning).toContain("its retained result was already discarded");
      expect(warning).toContain("nothing was changed");
    },
  );

  it("tells a contested parent lock apart from an interrupted decision", async () => {
    await start();
    const worker = await retainedWorker("task-39");

    // The parent's lock is held by another operation: the message names that, and promises no
    // reconciliation of its own.
    const lock = await acquireParentLockAsync(fixture.stateDir, parent.id);
    let contended: unknown;
    try {
      contended = (await cont("task-39")).result;
    } finally {
      lock.release();
    }
    expect(contended).toMatchObject({ block: true });
    const lockedReason = (contended as { reason: string }).reason;
    expect(lockedReason).toContain("another operation");
    expect(lockedReason).toContain("nothing was changed");
    expect(lockedReason).toContain("Repeat the continuation");
    expect(lockedReason).not.toContain("reconciliation");
    expect(lockedReason).not.toContain("in progress");
    expect(lockedReason).not.toContain("interrupted");
    expect(lockedReason).not.toContain("settles it");
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    expect(existsSync(worker.childPath)).toBe(true);

    // A claim of this delegation is the only case that reports one; it names the possibilities
    // and promises the retry only while the retained data is intact.
    fixture.registry.integrations.setStatus(worker.integrationId, "integrating");
    fixture.registry.delegations.setIntegrationStatus(worker.delegationId, "integrating");
    const { result } = await cont("task-39");
    expect(result).toMatchObject({ block: true });
    const interruptedReason = (result as { reason: string }).reason;
    expect(interruptedReason).toContain("marked integrating");
    expect(interruptedReason).toContain("may still be running");
    expect(interruptedReason).toContain("may have been interrupted");
    expect(interruptedReason).toContain("Repeat the continuation");
    expect(interruptedReason).toContain("candidate_changes");
    expect(interruptedReason).toContain(
      "resolves the mark only when the retained data is still intact",
    );
    expect(interruptedReason).toContain("child-changed");
    expect(interruptedReason).not.toContain("settles it");
    expect(interruptedReason).toContain("Nothing was changed");
    expect(interruptedReason).not.toContain("another operation");
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    expect(await refExists(changesetRef(worker.integrationId))).toBe(true);
  });

  it("keeps one winner when a discard waits for the parent lock and a continuation arrives", async () => {
    await start();
    const worker = await retainedWorker("task-32");
    const input: Record<string, unknown> = {
      task_id: "task-32",
      prompt: "fix the defect in the same workspace",
    };
    const lock = await acquireParentLockAsync(fixture.stateDir, parent.id);
    const decided = discardRetained({
      ...decisionOptions(worker.integrationId),
      lockTimeoutMs: 5_000,
    });
    let blocked: unknown;
    try {
      // The decision waits for the lock the test holds; the continuation is refused within its own
      // bounded wait and settles first, so this order is the test's, not the scheduler's.
      blocked = await pi.fire(
        "tool_call",
        { type: "tool_call", toolName: CONTINUE_TOOL, toolCallId: "continue-lock", input },
        ctx,
      );
    } finally {
      lock.release();
    }
    const dropped = await decided;

    expect(blocked).toMatchObject({ block: true });
    expect((blocked as { reason: string }).reason).toContain("another operation");
    expect(input).toEqual({ task_id: "task-32", prompt: "fix the defect in the same workspace" });
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    expect(dropped.status).toBe("discarded");
    expect(dropped.removedPath).toBe(worker.childPath);
    expect(existsSync(worker.childPath)).toBe(false);
    expect(await refExists(changesetRef(worker.integrationId))).toBe(false);
  });

  it("leaves the continuation as written and shows the refusal when strict mode is off", async () => {
    await start({ piWorkspaces: { strict: false } });
    const worker = await retainedWorker("task-14");
    await rm(worker.childPath, { recursive: true, force: true });
    const before = executionOf(worker.delegationId);

    const { input, result } = await cont("task-14");

    expect(result).toBeUndefined();
    expect(input).toEqual({ task_id: "task-14", prompt: "fix the defect in the same workspace" });
    expect(ctx.notifications.map((notice) => notice.message).join("\n")).toContain(
      worker.childPath,
    );
    expect(executionOf(worker.delegationId)).toBe(before);
  });

  it.each(["merged", "discarded"] as const)(
    "leaves a continuation of a %s delegation untouched",
    async (decided) => {
      await start();
      const worker = await retainedWorker(`task-${decided}`);
      const options = {
        registry: fixture.registry,
        config: fixture.config,
        integrationId: worker.integrationId,
        stateDir: fixture.stateDir,
        lockDir: fixture.stateDir,
      };
      if (decided === "merged") await integrateRetained(options);
      else await discardRetained(options);
      const before = executionOf(worker.delegationId);

      const { input, result } = await cont(`task-${decided}`);

      expect(result).toBeUndefined();
      expect(input).toEqual({
        task_id: `task-${decided}`,
        prompt: "fix the defect in the same workspace",
      });
      expect(executionOf(worker.delegationId)).toBe(before);
    },
  );

  it("leaves a continuation of an unknown task id untouched", async () => {
    await start();
    const worker = await retainedWorker("task-15");
    const before = executionOf(worker.delegationId);

    const { input, result } = await cont("task-never-seen");

    expect(result).toBeUndefined();
    expect(input).toEqual({
      task_id: "task-never-seen",
      prompt: "fix the defect in the same workspace",
    });
    expect(executionOf(worker.delegationId)).toBe(before);
    expect(await integrationFor(worker.childWorkspaceId)).toHaveLength(1);
  });

  it("leaves every delegation as it was when a batch of continuations is blocked", async () => {
    await start({ piWorkspaces: { strict: true } });
    const live = await retainedWorker("task-20");
    const dead = await retainedWorker("task-21");
    await rm(dead.childPath, { recursive: true, force: true });
    const liveBefore = executionOf(live.delegationId);
    const deadBefore = executionOf(dead.delegationId);

    const { input, written, result } = await batch(["task-20", "task-21"]);

    expect(result).toMatchObject({ block: true });
    expect((result as { reason: string }).reason).toContain(dead.childPath);
    expect(JSON.stringify(input)).toBe(written);
    expect(executionOf(live.delegationId)).toBe(liveBefore);
    expect(executionOf(dead.delegationId)).toBe(deadBefore);
  });

  it("marks only the live continuation running when the batch is not blocked", async () => {
    await start({ piWorkspaces: { strict: false } });
    const live = await retainedWorker("task-22");
    const dead = await retainedWorker("task-23");
    await rm(dead.childPath, { recursive: true, force: true });
    const deadBefore = executionOf(dead.delegationId);

    const { input, written, result } = await batch(["task-22", "task-23"]);

    expect(result).toBeUndefined();
    expect(JSON.stringify(input)).toBe(written);
    expect(executionOf(live.delegationId)).toBe("running");
    expect(executionOf(dead.delegationId)).toBe(deadBefore);
    expect(ctx.notifications.map((notice) => notice.message).join("\n")).toContain(dead.childPath);
  });

  it("captures nothing while an integration of the same delegation is in flight", async () => {
    await start();
    const worker = await retainedWorker("task-16");
    fixture.registry.integrations.setStatus(worker.integrationId, "integrating");
    fixture.registry.delegations.setIntegrationStatus(worker.delegationId, "integrating");
    await writeFileAt(worker.childPath, "docs.md", "second pass\n");

    const block = await complete("task-16", "completed");

    expect(block).toContain("could not be retained");
    expect(block).toContain("in flight");
    expect(await integrationFor(worker.childWorkspaceId)).toHaveLength(1);
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("integrating");
    expect(await loadChangesetRecord(fixture.stateDir, worker.integrationId)).not.toBeNull();
  });

  it("does not infer execution history from a queued observation", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("review-queued");
    // A native `queued` observation overwrites the recorded execution status of a task that
    // already completed and still has a retained pin: the row then proves the status, not the
    // history of the task.
    await pi.fire(
      "tool_result",
      resultEvent("review-queued-result", "review-queued", "queued"),
      ctx,
    );
    expect(executionOf(worker.delegationId)).toBe("queued");
    expect(await refExists(changesetRef(worker.integrationId))).toBe(true);

    const { result } = await cont("review-queued");

    expect(result).toMatchObject({
      block: true,
      reason: expect.stringContaining("recorded as queued"),
    });
    expect((result as { reason: string }).reason).not.toContain("never started");
  });

  it("does not promise that retrying a stale claim settles it", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("review-stale");
    fixture.registry.integrations.setStatus(worker.integrationId, "integrating");
    // An edit newer than the capture: the saved record and the pin are still intact, but the
    // child holds content the retained changeset never captured.
    await writeFileAt(worker.childPath, "src.ts", "uncaptured edit\n");
    expect(await loadChangesetRecord(fixture.stateDir, worker.integrationId)).not.toBeNull();
    expect(await refExists(changesetRef(worker.integrationId))).toBe(true);

    const { result } = await cont("review-stale");

    expect(result).toMatchObject({ block: true });
    // The retry the message used to promise would refuse and leave the mark in place.
    await expect(reconcile({ action: "discard", id: worker.integrationId })).rejects.toThrow(
      /child-changed/,
    );
    expect(fixture.registry.integrations.get(worker.integrationId)?.status).toBe("integrating");
    expect((result as { reason: string }).reason).not.toContain("settles it");
  });

  it("reports a retained result whose integration row is no longer there", async () => {
    await start({ piWorkspaces: { strict: true } });
    const worker = await retainedWorker("review-orphaned-row");
    deleteIntegrationRow(worker.integrationId);
    // The row is gone; the changeset record and its pin are not.
    expect(await loadChangesetRecord(fixture.stateDir, worker.integrationId)).not.toBeNull();
    expect(await refExists(changesetRef(worker.integrationId))).toBe(true);
    const snapshot = await noWriteFacts({
      children: [worker.childPath],
      integrations: [worker.integrationId],
    });

    const { result } = await cont("review-orphaned-row");

    expect(result).toMatchObject({ block: true });
    const reason = (result as { reason: string }).reason;
    // The read establishes that no row was found, not that none was ever recorded.
    expect(reason).toContain("no retained integration row was found for this delegation");
    expect(reason).not.toContain("was recorded");
    expect(executionOf(worker.delegationId)).toBe("succeeded");
    expect(
      await noWriteFacts({
        children: [worker.childPath],
        integrations: [worker.integrationId],
      }),
    ).toEqual(snapshot);
  });
});

describe("overlapping completions of one delegation", () => {
  /** The same attempt delivered on both channels at once: foreground and background, unawaited. */
  async function bothChannels(taskId: string, round: number) {
    const [foreground, background] = await Promise.all([
      pi.fire("tool_result", resultEvent(`overlap-foreground-${round}`, taskId, "completed"), ctx),
      pi.fire("message_end", backgroundEvent(1_700_000_000_000 + round, taskId, "completed"), ctx),
    ]);
    return { foreground: blockOf(foreground), background: messageTextOf(background) };
  }

  it("leaves exactly one pending integration when two completions overlap", async () => {
    await start();
    // Three rounds with fresh delegations: the interleaving is what this pins, not one lucky run.
    for (const round of [1, 2, 3]) {
      const taskId = `task-overlap-${round}`;
      const child = await launch("worker", taskId);
      await writeFileAt(child.childPath, "src.ts", `overlap round ${round}\n`);

      const blocks = await bothChannels(taskId, round);
      expect(blocks.foreground).toContain(child.childPath);
      expect(blocks.background).toContain(child.childPath);

      const integrations = await integrationFor(child.childWorkspaceId);
      const pending = integrations.filter((integration) => integration.status === "pending");
      expect(pending).toHaveLength(1);
      // The second completion supersedes the first instead of leaving both undecided.
      expect(integrations.filter((integration) => integration.status === "discarded")).toHaveLength(
        1,
      );
      expect(integrations).toHaveLength(2);
      expect(fixture.registry.delegations.get(child.delegationId)?.integrationStatus).toBe(
        "pending",
      );
      expect(existsSync(child.childPath)).toBe(true);
    }
  });

  it("captures nothing when a completion overlaps an integration already in flight", async () => {
    await start();
    const child = await launch("worker", "task-overlap-inflight");
    await writeFileAt(child.childPath, "src.ts", "first pass\n");
    await complete("task-overlap-inflight", "completed", "inflight-first");
    const [pending] = await integrationFor(child.childWorkspaceId);
    if (pending === undefined) throw new Error("expected one retained integration");
    fixture.registry.integrations.setStatus(pending.id, "integrating");
    fixture.registry.delegations.setIntegrationStatus(child.delegationId, "integrating");
    await writeFileAt(child.childPath, "docs.md", "second pass\n");

    const blocks = await bothChannels("task-overlap-inflight", 99);

    for (const block of [blocks.foreground, blocks.background]) {
      expect(block).toContain("could not be retained");
      expect(block).toContain("in flight");
    }
    const integrations = await integrationFor(child.childWorkspaceId);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("integrating");
    expect(await loadChangesetRecord(fixture.stateDir, pending.id)).not.toBeNull();
    expect(existsSync(child.childPath)).toBe(true);
  });

  it("treats one attempt delivered on both channels as two completions (no shared identity)", async () => {
    // Deliberate, not a guess: the foreground delivery is keyed by `tool:<toolCallId>` and the
    // background one by `message:<timestamp>`, and the native result carries only the task id and
    // the status. Nothing in either delivery distinguishes "the same attempt reported twice" from
    // "a continued attempt finishing again", so the two channels cannot be deduplicated against
    // each other. What is guaranteed instead is the delegation invariant: one pending record, and
    // the earlier changeset discarded. If an attempt identity ever reaches the native result, this
    // is the test that must change.
    await start();
    const child = await launch("worker", "task-channels");
    await writeFileAt(child.childPath, "src.ts", "one attempt\n");
    await complete("task-channels", "completed", "channel-foreground");
    const [first] = await integrationFor(child.childWorkspaceId);

    await backgroundComplete("task-channels", "completed", 1_700_000_000_500);

    const after = await integrationFor(child.childWorkspaceId);
    expect(after).toHaveLength(2);
    expect(after.filter((integration) => integration.status === "pending")).toHaveLength(1);
    expect(after.find((integration) => integration.id === first?.id)?.status).toBe("discarded");
    expect(existsSync(child.childPath)).toBe(true);
  });
});

describe("integration wording", () => {
  const SOURCES = ["lib/delegation.ts", "lib/reconcile/notify.ts", "lib/diagnostics/index.ts"];

  it("never describes integration at a safe parent boundary", async () => {
    for (const relative of SOURCES) {
      const text = await readFile(
        fileURLToPath(new URL(`../../${relative}`, import.meta.url)),
        "utf8",
      );
      expect(text, relative).not.toMatch(/safe parent boundary/i);
      expect(text, relative).not.toMatch(/safe point/i);
      expect(text, relative).not.toMatch(/reconcil\w* automatically/i);
      expect(text, relative).not.toMatch(/reconcile the changeset into the parent workspace/i);
    }
  });
});
