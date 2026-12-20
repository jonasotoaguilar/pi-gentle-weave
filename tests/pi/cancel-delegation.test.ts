import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import type { PiToolInfo } from "../../lib/api.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { isSafeIntegrationPoint } from "../../lib/reconcile/index.ts";
import { acquireLease, processStartMarker, releaseLease } from "../../lib/registry/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { commitAll, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

const RUN_TOOL = "subagent_run";
const CANCEL_TOOL = "subagent_cancel";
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
let installed: InstalledExtension | null = null;
let pi: FakePi;
let ctx: FakeContext;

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

async function start(): Promise<void> {
  pi = createFakePi({ settings: {}, tools: PI_TOOLS });
  installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  ctx = createFakeContext({ cwd: parent.path, recordedCwd: parent.path });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
}

async function launchBackground(toolCallId: string, taskId: string): Promise<string> {
  const launchInput = { agent: "worker", task: "implement", mode: "background" };
  await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: RUN_TOOL, toolCallId, input: launchInput },
    ctx,
  );
  const delegation = fixture.registry.delegations.list({ parentWorkspaceId: parent.id }).at(-1);
  if (delegation === undefined) throw new Error("expected one delegation");
  await pi.fire(
    "tool_result",
    {
      type: "tool_result",
      toolName: RUN_TOOL,
      toolCallId,
      input: launchInput,
      content: [{ type: "text", text: "Started in background." }],
      details: { gentleAgents: { taskId, mode: "background", status: "running" } },
      isError: false,
    },
    ctx,
  );
  return delegation.id;
}

async function cancelTask(toolCallId: string, taskId: string, isError: boolean): Promise<void> {
  const cancelInput = { task_id: taskId };
  await pi.fire(
    "tool_call",
    { type: "tool_call", toolName: CANCEL_TOOL, toolCallId, input: cancelInput },
    ctx,
  );
  await pi.fire(
    "tool_result",
    {
      type: "tool_result",
      toolName: CANCEL_TOOL,
      toolCallId,
      input: cancelInput,
      content: [
        {
          type: "text",
          text: isError ? `Could not cancel task ${taskId}.` : `Cancelled task ${taskId}.`,
        },
      ],
      details: {},
      isError,
    },
    ctx,
  );
}

describe("cancelled delegations", () => {
  it("marks the delegation cancelled when subagent_cancel succeeds and stops blocking safe points", async () => {
    await start();
    const delegationId = await launchBackground("launch-1", "task-cancel-1");
    expect(fixture.registry.delegations.get(delegationId)?.executionStatus).toBe("running");

    await cancelTask("cancel-1", "task-cancel-1", false);

    expect(fixture.registry.delegations.get(delegationId)?.executionStatus).toBe("cancelled");
    await expect(
      isSafeIntegrationPoint({ registry: fixture.registry, parentWorkspaceId: parent.id }),
    ).resolves.toBe(true);
  });

  it("does not mark the delegation cancelled when subagent_cancel fails", async () => {
    await start();
    const delegationId = await launchBackground("launch-2", "task-cancel-2");

    await cancelTask("cancel-2", "task-cancel-2", true);

    expect(fixture.registry.delegations.get(delegationId)?.executionStatus).toBe("running");
  });
});

describe("stale delegations on session start", () => {
  it("retires queued delegations launched by a dead session and keeps a live session's delegation", async () => {
    const liveRoot = await createRootWorkspace({ ...fixture.context(), name: "live-parent" });
    const liveLease = acquireLease(
      liveRoot.id,
      {
        sessionId: "live-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: fixture.registry.dbPath },
    );
    const stale = fixture.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
      executionStatus: "queued",
      launchingSessionId: "dead-session",
    });
    const live = fixture.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
      executionStatus: "running",
      launchingSessionId: "live-session",
    });

    try {
      await start();
      expect(fixture.registry.delegations.get(stale.id)?.executionStatus).toBe("cancelled");
      expect(fixture.registry.delegations.get(live.id)?.executionStatus).toBe("running");
    } finally {
      releaseLease(liveRoot.id, liveLease.generation, { dbPath: fixture.registry.dbPath });
    }
  });
});
