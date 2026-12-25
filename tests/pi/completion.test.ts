import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGentleShellAdapter } from "../../lib/adapter/index.ts";
import { correlateCompletion } from "../../lib/delegation.ts";
import { openRegistry, type Registry } from "../../lib/registry/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { runtimeState, testConfig } from "./fake.ts";

let stateDir: string;
let registry: Registry;
let parent: WorkspaceRecord;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pi-ws-pi-completion-"));
  registry = openRegistry(join(stateDir, "registry.db"));
  registry.repositories.upsert({ commonDir: "/tmp/repo/.git", primaryPath: "/tmp/repo" });
  const repositoryId = registry.repositories.getByCommonDir("/tmp/repo/.git")?.id ?? "repo-1";
  parent = registry.workspaces.markCreated(
    registry.workspaces.createIntent({
      repositoryId,
      kind: "root",
      provenance: "automatic",
      displayName: "workspace-1",
      path: join(stateDir, "parent"),
    }).id,
  );
});

afterEach(async () => {
  registry.close();
  await rm(stateDir, { recursive: true, force: true });
});

function correlatedDelegation(taskId = "task-1") {
  const delegation = registry.delegations.create({ role: "worker", parentWorkspaceId: parent.id });
  registry.delegations.attachTask(delegation.id, taskId);
  return delegation;
}

function state(overrides: Parameters<typeof testConfig>[0] = {}) {
  const adapter = createGentleShellAdapter();
  adapter.discover([
    { name: "subagent_run", parameters: ["agent", "task", "mode", "workspace_root"] },
    { name: "subagent_continue", parameters: ["task_id"] },
  ]);
  return runtimeState({
    adapter,
    binding: { kind: "managed", workspace: parent },
    registry,
    stateDir,
    config: testConfig(overrides),
  });
}

describe("correlateCompletion", () => {
  it("reports a managed delegation that ran without an isolated child workspace", async () => {
    correlatedDelegation();

    const report = await correlateCompletion({
      state: state(),
      toolName: "subagent_run",
      eventKey: "tool:call-1",
      result: { details: { taskId: "task-1", status: "completed" }, content: [], isError: false },
    });

    expect(report?.block).toContain("without an isolated worktree");
    expect(report?.block).toContain(parent.path);
    expect(report?.block).toContain("Nothing was retained or changed by the plugin");
    expect(report?.block).not.toContain("merged");
    expect(registry.integrations.listForWorkspace(parent.id)).toHaveLength(0);
  });

  it("reports a delivery that carries no event identity only once", async () => {
    correlatedDelegation();
    // Both deliveries share one runtime: the fallback identity is the delegation and the status the
    // delivery reports, so the second report of the same result changes nothing.
    const runtime = state();
    const result = {
      details: { taskId: "task-1", status: "completed" },
      content: [],
      isError: false,
    };

    const first = await correlateCompletion({ state: runtime, toolName: "subagent_run", result });
    const second = await correlateCompletion({ state: runtime, toolName: "subagent_run", result });

    expect(first?.block).toContain("without an isolated worktree");
    expect(second).toBeNull();
  });

  it("does nothing for an execution that has not finished", async () => {
    correlatedDelegation();

    const report = await correlateCompletion({
      state: state(),
      toolName: "subagent_run",
      eventKey: "tool:call-1",
      result: { details: { taskId: "task-1", status: "running" }, content: [], isError: false },
    });

    expect(report).toBeNull();
    expect(registry.integrations.listForWorkspace(parent.id)).toHaveLength(0);
  });

  it("does nothing for agents the plugin does not manage", async () => {
    const delegation = registry.delegations.create({
      role: "explore",
      parentWorkspaceId: parent.id,
    });
    registry.delegations.attachTask(delegation.id, "task-2");

    const report = await correlateCompletion({
      state: state(),
      toolName: "subagent_run",
      eventKey: "tool:call-1",
      result: { details: { taskId: "task-2", status: "completed" }, content: [], isError: false },
    });

    expect(report).toBeNull();
  });

  it.each(["uncorrelated", "running", "explore"] as const)(
    "does not consume a completion key on a %s event",
    async (kind) => {
      const worker = correlatedDelegation();
      if (kind === "explore") {
        registry.delegations.create({
          role: "explore",
          taskId: "explore-task",
          parentWorkspaceId: parent.id,
        });
      }
      const runtime = state();
      const deliver = (taskId: string, status: string) =>
        correlateCompletion({
          state: runtime,
          toolName: "subagent_run",
          eventKey: "shared-event",
          result: { details: { taskId, status }, isError: false },
        });
      const firstTask =
        kind === "explore" ? "explore-task" : kind === "running" ? "task-1" : "unknown";
      expect(await deliver(firstTask, kind === "running" ? "running" : "completed")).toBeNull();
      expect(await deliver("task-1", "completed")).not.toBeNull();
      expect(registry.delegations.get(worker.id)?.executionStatus).toBe("succeeded");
    },
  );

  it("ignores results whose task id is not correlated", async () => {
    const report = await correlateCompletion({
      state: state(),
      toolName: "subagent_run",
      eventKey: "tool:call-1",
      result: {
        details: { taskId: "unknown-task", status: "completed" },
        content: [],
        isError: false,
      },
    });
    expect(report).toBeNull();
  });

  it("ignores tools that are not delegation results", async () => {
    correlatedDelegation();

    const report = await correlateCompletion({
      state: state(),
      toolName: "read",
      eventKey: "tool:call-1",
      result: { details: { taskId: "task-1", status: "completed" }, content: [], isError: false },
    });
    expect(report).toBeNull();
  });

  it("reports completion-not-retained instead of throwing when the registry fails", async () => {
    correlatedDelegation();
    const original = registry.delegations.getByTaskId.bind(registry.delegations);
    registry.delegations.getByTaskId = () => {
      throw new Error("registry exploded");
    };
    try {
      const report = await correlateCompletion({
        state: state(),
        toolName: "subagent_run",
        eventKey: "tool:call-registry-failure",
        result: { details: { taskId: "task-1", status: "completed" }, content: [], isError: false },
      });
      expect(report?.block).toContain("not");
      expect(report?.block).toContain("retained");
      expect(report?.block).toContain("registry exploded");
    } finally {
      registry.delegations.getByTaskId = original;
    }
  });

  it("does nothing when the extension is disabled", async () => {
    correlatedDelegation();

    const report = await correlateCompletion({
      state: state({ enabled: false }),
      toolName: "subagent_run",
      eventKey: "tool:call-1",
      result: { details: { taskId: "task-1", status: "completed" }, content: [], isError: false },
    });
    expect(report).toBeNull();
  });
});
