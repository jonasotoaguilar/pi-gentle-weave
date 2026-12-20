import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import type { PiContextMessage, PiToolInfo } from "../../lib/api.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { commitAll, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

const RUN_TOOL = "subagent_run";
const BACKGROUND_RESULT = "gentle-agents.result";
const INTEGRATION_BLOCK = "pi-workspaces: candidate changes";

let h: LifecycleFixture;
let parent: WorkspaceRecord;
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
  parent = await createRootWorkspace({ ...h.context(), name: "parent" });
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await h.cleanup();
});

async function start(): Promise<void> {
  pi = createFakePi({ settings: {}, tools: PI_TOOLS });
  installed = install(pi, { stateDir: h.stateDir, mergeCycle: async () => null });
  ctx = createFakeContext({ cwd: parent.path, recordedCwd: parent.path });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
}

interface StartedBackground {
  delegationId: string;
  childId: string;
  childPath: string;
  taskId: string;
}

async function startBackgroundWorker(taskId: string): Promise<StartedBackground> {
  const toolCallId = `bg-launch-${++counter}`;
  const input: Record<string, unknown> = { agent: "worker", task: "implement", mode: "background" };
  const call = await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: RUN_TOOL, toolCallId, input },
    ctx,
  );
  expect(call).toBeUndefined();
  const delegation = h.registry.delegations.list({ parentWorkspaceId: parent.id }).at(-1);
  if (delegation === undefined) throw new Error("expected one delegation");
  const child =
    delegation.childWorkspaceId === null
      ? null
      : h.registry.workspaces.get(delegation.childWorkspaceId);
  if (child === null) throw new Error("expected one child workspace");
  await pi.fire(
    "tool_result",
    {
      type: "tool_result",
      toolName: RUN_TOOL,
      toolCallId,
      input,
      content: [{ type: "text", text: "Started in background." }],
      details: { gentleAgents: { taskId, mode: "background", status: "running" } },
      isError: false,
    },
    ctx,
  );
  await writeFileAt(child.path, "src.ts", "idle background edit\n");
  return { delegationId: delegation.id, childId: child.id, childPath: child.path, taskId };
}

function messageText(result: unknown): string {
  const content = (result as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (typeof content !== "string") throw new Error("expected string message content");
  return content;
}

function contextMessages(result: unknown): readonly PiContextMessage[] | undefined {
  return (result as { messages?: PiContextMessage[] } | undefined)?.messages;
}

describe("idle background completion", () => {
  it("correlates and retains an idle completion on before_agent_start and displays the integration block", async () => {
    await start();
    const started = await startBackgroundWorker("task-idle-1");
    const completedAt = "2026-01-02T03:04:05.000Z";
    ctx.sessionEntries.push({
      type: "custom_message",
      id: "idle-result-1",
      customType: BACKGROUND_RESULT,
      content: "Subagent worker finished.",
      display: true,
      details: { gentleAgents: { taskId: started.taskId, status: "completed" } },
      timestamp: completedAt,
    });

    const woke = (await pi.fire(
      "before_agent_start",
      {
        type: "before_agent_start",
        messageType: "custom",
        systemPrompt: "",
        message: {
          role: "custom",
          customType: "gentle-agents.wake",
          content: "Background work finished.",
          display: true,
          timestamp: Date.parse(completedAt),
        },
      },
      ctx,
    )) as { message?: { customType?: string; content?: unknown; display?: boolean } } | undefined;

    const delegation = h.registry.delegations.get(started.delegationId);
    expect(delegation?.executionStatus).toBe("succeeded");
    expect(delegation?.integrationStatus).toBe("pending");
    const integrations = h.registry.integrations.listForWorkspace(started.childId);
    expect(integrations).toHaveLength(1);
    const integration = integrations[0];
    if (integration === undefined) throw new Error("expected retained integration");
    expect(integration.status).toBe("pending");
    expect(existsSync(started.childPath)).toBe(true);
    expect(await readFile(join(parent.path, "src.ts"), "utf8")).toBe("base source\n");

    expect(woke?.message?.customType).toBe("pi-workspaces.integration");
    expect(woke?.message?.display).toBe(true);
    const displayed = messageText(woke);
    expect(displayed).toContain(started.childPath);
    expect(displayed).toContain(integration.id);
    expect(displayed).not.toContain("candidate_changes(");
    expect(displayed).not.toContain("inspect");

    // The model context sees the integration block on the persisted result message exactly once.
    const original: PiContextMessage = {
      role: "custom",
      customType: BACKGROUND_RESULT,
      content: "Subagent worker finished.",
      details: { gentleAgents: { taskId: started.taskId, status: "completed" } },
      timestamp: Date.parse(completedAt),
    };
    const firstContext = await pi.fire("context", { type: "context", messages: [original] }, ctx);
    const visible = contextMessages(firstContext) ?? [original];
    const visibleContent = String(visible[0]?.content ?? "");
    expect(visibleContent.split(INTEGRATION_BLOCK).length - 1).toBe(1);
    expect(visibleContent).toContain(integration.id);
    expect(visibleContent).not.toContain("candidate_changes");

    const secondContext = await pi.fire("context", { type: "context", messages: visible }, ctx);
    const stillVisible = contextMessages(secondContext) ?? visible;
    const stillContent = String(stillVisible[0]?.content ?? "");
    expect(stillContent.split(INTEGRATION_BLOCK).length - 1).toBe(1);

    // A later run does not process the same persisted entry again or create a second integration.
    const again = (await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", prompt: "continue", systemPrompt: "" },
      ctx,
    )) as { message?: unknown } | undefined;
    expect(again?.message).toBeUndefined();
    expect(h.registry.integrations.listForWorkspace(started.childId)).toHaveLength(1);
    expect(h.registry.integrations.get(integration.id)?.status).toBe("pending");
  });

  it("leads an active-run result message with the integration block and never duplicates it on before_agent_start", async () => {
    await start();
    const started = await startBackgroundWorker("task-active-1");
    const timestamp = 1_700_000_000_700;
    const sentBefore = pi.sentMessages.length;
    const active = await pi.fire(
      "message_end",
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: BACKGROUND_RESULT,
          content: "Subagent worker finished.",
          display: true,
          timestamp,
          details: { gentleAgents: { taskId: started.taskId, status: "completed" } },
        },
      },
      ctx,
    );
    // No steered custom message: Pi delivers one after the current turn, so the answer card and
    // the model's next call would not carry the integration id.
    expect(
      pi.sentMessages
        .slice(sentBefore)
        .filter((message) => message.customType === "pi-workspaces.integration"),
    ).toHaveLength(0);
    const activeContent = String(
      (active as { message?: { content?: unknown } })?.message?.content ?? "",
    );
    expect(activeContent).toContain("Subagent worker finished.");
    const integrations = h.registry.integrations.listForWorkspace(started.childId);
    expect(integrations).toHaveLength(1);
    const integration = integrations[0];
    if (integration === undefined) throw new Error("expected retained integration");
    const block = `pi-workspaces: candidate changes ${integration.id} in isolated worktree ${started.childPath}.`;
    expect(activeContent.startsWith(`${block}\n`)).toBe(true);
    expect(activeContent.split(INTEGRATION_BLOCK).length - 1).toBe(1);

    // Pi persists the replaced result message as-is; the idle scan must not correlate it again.
    ctx.sessionEntries.push({
      type: "custom_message",
      id: "active-result-1",
      customType: BACKGROUND_RESULT,
      content: activeContent,
      display: true,
      details: { gentleAgents: { taskId: started.taskId, status: "completed" } },
      // Pi stamps persisted custom messages with a fresh timestamp.
      timestamp: new Date(timestamp + 60_000).toISOString(),
    });

    const woke = (await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", prompt: "next", systemPrompt: "" },
      ctx,
    )) as { message?: unknown } | undefined;
    expect(woke?.message).toBeUndefined();
    expect(
      pi.sentMessages
        .slice(sentBefore)
        .filter((message) => message.customType === "pi-workspaces.integration"),
    ).toHaveLength(0);
    expect(h.registry.integrations.listForWorkspace(started.childId)).toHaveLength(1);
    expect(h.registry.integrations.get(integration.id)?.status).toBe("pending");
    expect(h.registry.delegations.get(started.delegationId)?.integrationStatus).toBe("pending");
    expect(existsSync(started.childPath)).toBe(true);
  });

  it("never re-correlates a result persisted with the older active-run delivery marker", async () => {
    await start();
    const started = await startBackgroundWorker("task-legacy-marker");
    ctx.sessionEntries.push({
      type: "custom_message",
      id: "legacy-active-1",
      customType: BACKGROUND_RESULT,
      content: "Subagent worker finished.",
      display: true,
      details: {
        gentleAgents: { taskId: started.taskId, status: "completed" },
        "pi-workspaces.integrationDelivered": true,
      },
      timestamp: "2026-01-02T03:04:05.000Z",
    });

    const woke = (await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", prompt: "next", systemPrompt: "" },
      ctx,
    )) as { message?: unknown } | undefined;
    expect(woke?.message).toBeUndefined();
    expect(h.registry.integrations.listForWorkspace(started.childId)).toHaveLength(0);
  });
});
