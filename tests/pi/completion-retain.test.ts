import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRootWorkspace } from "../../src/core/lifecycle/index.ts";
import { loadChangesetRecord } from "../../src/core/reconcile/store.ts";
import type { WorkspaceRecord } from "../../src/core/types.ts";
import type { PiToolInfo } from "../../src/pi/api.ts";
import { type InstalledExtension, install } from "../../src/pi/extension.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { commitAll, git, writeFileAt } from "../core/git/helpers.ts";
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
  installed = install(pi, { stateDir: fixture.stateDir });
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

/** Deliver the foreground result of a delegation and return the block the parent model reads. */
async function complete(
  taskId: string,
  status: string,
  toolCallId = `result-${++counter}`,
): Promise<string> {
  const result = await pi.fire(
    "tool_result",
    {
      type: "tool_result",
      toolName: RUN_TOOL,
      toolCallId,
      input: {},
      content: [{ type: "text", text: "Subagent worker finished." }],
      details: { gentleAgents: { taskId, status } },
      isError: status !== "completed",
    },
    ctx,
  );
  return blockOf(result);
}

/** Deliver the background result message of a delegation and return its replacement content. */
async function backgroundComplete(
  taskId: string,
  status: string,
  timestamp: number,
): Promise<string> {
  const result = await pi.fire(
    "message_end",
    {
      type: "message_end",
      message: {
        role: "custom",
        customType: BACKGROUND_RESULT,
        content: "Subagent worker finished.",
        display: true,
        timestamp,
        details: { gentleAgents: { taskId, status } },
      },
    },
    ctx,
  );
  const content = (result as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (typeof content !== "string") {
    throw new Error(`expected a replacement message, received ${JSON.stringify(result)}`);
  }
  return content;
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

describe("completion retention", () => {
  it("retains a foreground worker result and never touches the parent worktree", async () => {
    await start();
    const child = await launch("worker", "task-1");
    await writeFileAt(child.childPath, "src.ts", "worker source\n");
    await writeFileAt(child.childPath, "added.ts", "new file\n");
    const before = await parentFacts();

    const block = await complete("task-1", "completed");

    expect(block).toContain("worker finished with execution status succeeded");
    expect(block).toContain(parent.path);
    expect(block).toContain(child.childPath);
    expect(block).toContain("added.ts");
    expect(block).toContain("src.ts");
    expect(block).toContain("workspace_reconcile");
    expect(block).toContain("integrate never commits");
    expect(block).toContain("integrate and discard remove the child worktree");
    expect(block).not.toMatch(/automatic|automatically|safe parent boundary|queued for a safe/i);

    const integrations = await integrationFor(child.childWorkspaceId);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("pending");
    expect(block).toContain(integrations[0]?.id ?? "missing integration id");

    const record = await loadChangesetRecord(fixture.stateDir, integrations[0]?.id ?? "");
    expect([...(record?.descriptor.changes.map((change) => change.path) ?? [])].sort()).toEqual([
      "added.ts",
      "src.ts",
    ]);

    expect(await parentFacts()).toEqual(before);
    expect(existsSync(child.childPath)).toBe(true);
    expect(fixture.registry.delegations.get(child.delegationId)?.integrationStatus).toBe("pending");
  });

  it("retains a background worker result in the replacement message", async () => {
    await start();
    const child = await launch("worker", "task-2");
    await writeFileAt(child.childPath, "docs.md", "worker docs\n");
    const before = await parentFacts();

    const content = await backgroundComplete("task-2", "completed", 1_700_000_000_000);

    expect(content).toContain("Subagent worker finished.");
    expect(content).toContain("worker finished with execution status succeeded");
    expect(content).toContain(child.childPath);
    expect(content).toContain("docs.md");
    expect(content).toContain("workspace_reconcile");

    const integrations = await integrationFor(child.childWorkspaceId);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("pending");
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

      expect(block).toContain(`execution status ${status}`);
      expect(block).toContain(child.childPath);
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

    expect(block).toContain("nothing to integrate");
    expect(block).toContain(parent.path);
    expect(block).not.toContain("workspace_reconcile");
    expect(await integrationFor(child.childWorkspaceId)).toHaveLength(0);
    expect(existsSync(child.childPath)).toBe(false);
    expect(fixture.registry.workspaces.get(child.childWorkspaceId)?.lifecycle).toBe("archived");
  });

  it("removes a verify child without edits and retains one with source edits", async () => {
    await start();
    const clean = await launch("verify", "task-4");
    const cleanBlock = await complete("task-4", "completed");
    expect(cleanBlock).toContain("nothing to integrate");
    expect(await integrationFor(clean.childWorkspaceId)).toHaveLength(0);
    expect(existsSync(clean.childPath)).toBe(false);

    const dirty = await launch("verify", "task-5");
    await writeFileAt(dirty.childPath, "src.ts", "verify touched source\n");
    const dirtyBlock = await complete("task-5", "completed");

    const integrations = await integrationFor(dirty.childWorkspaceId);
    expect(integrations).toHaveLength(1);
    expect(integrations[0]?.status).toBe("pending");
    expect(dirtyBlock).toContain("src.ts");
    expect(dirtyBlock).toMatch(/retained for diagnosis/);
    expect(existsSync(dirty.childPath)).toBe(true);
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

    expect(block).toContain("workspace_reconcile");
    expect(await integrationFor(child.childWorkspaceId)).toHaveLength(1);
  });
});

describe("integration wording", () => {
  const SOURCES = [
    "src/pi/delegation.ts",
    "src/core/reconcile/notify.ts",
    "src/core/diagnostics/index.ts",
  ];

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
