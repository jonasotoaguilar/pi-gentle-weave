import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGentleShellAdapter } from "../../src/core/adapter/index.ts";
import { openRegistry, type Registry } from "../../src/core/registry/index.ts";
import type { WorkspaceRecord } from "../../src/core/types.ts";
import { correlateCompletion } from "../../src/pi/delegation.ts";
import { runtimeState, testConfig } from "./fake.ts";

let stateDir: string;
let registry: Registry;
let parent: WorkspaceRecord;
let child: WorkspaceRecord;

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
  child = registry.workspaces.markCreated(
    registry.workspaces.createIntent({
      repositoryId,
      kind: "worker",
      provenance: "delegated",
      displayName: "child",
      path: join(stateDir, "child"),
      parentWorkspaceId: parent.id,
    }).id,
  );
});

afterEach(async () => {
  registry.close();
  await rm(stateDir, { recursive: true, force: true });
});

function correlatedDelegation() {
  const delegation = registry.delegations.create({ role: "worker", parentWorkspaceId: parent.id });
  registry.delegations.attachChild(delegation.id, child.id);
  registry.delegations.attachTask(delegation.id, "task-1");
  return delegation;
}

function state() {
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
    config: testConfig(),
  });
}

describe("correlateCompletion", () => {
  it("records execution and reports integration separately, never claiming merged", () => {
    const delegation = correlatedDelegation();
    const notice = correlateCompletion({
      state: state(),
      toolName: "subagent_run",
      result: { details: { taskId: "task-1", status: "completed" }, content: [], isError: false },
    });

    expect(notice?.kind).toBe("info");
    expect(notice?.message).toContain("execution=succeeded");
    expect(notice?.message).toContain("integration=pending");
    expect(notice?.message).toContain("not merged");
    expect(notice?.message.toLowerCase()).not.toContain("merged.");

    const recorded = registry.delegations.get(delegation.id);
    expect(recorded?.executionStatus).toBe("succeeded");
    expect(recorded?.integrationStatus).toBe("pending");
    expect(registry.integrations.listForWorkspace(child.id)).toHaveLength(1);
  });

  it("coalesces repeated results for the same delegation", () => {
    correlatedDelegation();
    const runtime = state();
    const first = correlateCompletion({
      state: runtime,
      toolName: "subagent_run",
      result: { details: { taskId: "task-1", status: "completed" }, content: [], isError: false },
    });
    expect(first).not.toBeNull();

    const second = correlateCompletion({
      state: runtime,
      toolName: "subagent_run",
      result: { details: { taskId: "task-1", status: "completed" }, content: [], isError: false },
    });
    expect(second).toBeNull();
    expect(registry.integrations.listForWorkspace(child.id)).toHaveLength(1);
  });

  it("keeps a failed execution out of the integration pipeline", () => {
    const delegation = correlatedDelegation();
    const notice = correlateCompletion({
      state: state(),
      toolName: "subagent_run",
      result: { details: { taskId: "task-1", status: "failed" }, content: [], isError: true },
    });

    expect(notice?.message).toContain("execution=failed");
    expect(notice?.message).toContain("integration=not_applicable");
    expect(registry.delegations.get(delegation.id)?.integrationStatus).toBe("not_applicable");
    expect(registry.integrations.listForWorkspace(child.id)).toHaveLength(0);
  });

  it("reports the durable integration state that reconciliation recorded", () => {
    const delegation = correlatedDelegation();
    registry.delegations.setExecutionStatus(delegation.id, "succeeded");
    registry.delegations.setIntegrationStatus(delegation.id, "merged");

    const notice = correlateCompletion({
      state: state(),
      toolName: "subagent_run",
      result: { details: { taskId: "task-1", status: "completed" }, content: [], isError: false },
    });

    expect(notice?.message).toContain("integration=merged");
    expect(notice?.message).toContain("durably applied");
  });

  it("ignores results whose task id is not correlated", () => {
    const notice = correlateCompletion({
      state: state(),
      toolName: "subagent_run",
      result: {
        details: { taskId: "unknown-task", status: "completed" },
        content: [],
        isError: false,
      },
    });
    expect(notice).toBeNull();
  });
});
