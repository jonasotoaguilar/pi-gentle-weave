import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  attachLaunchPlan,
  batchPlan,
  interceptToolCall,
  LAUNCH_PLAN_FIELD,
  type LaunchArgs,
  type LaunchPlan,
} from "../../../lib/adapter/index.ts";
import type { DelegationRecord } from "../../../lib/types.ts";
import { type AdapterFixture, delegate, prepareInput, setupAdapter } from "./helpers.ts";

let f: AdapterFixture;

beforeEach(async () => {
  f = await setupAdapter();
});

afterEach(async () => {
  await f.cleanup();
});

/** Prepare one writer and return its correlation plan. */
async function preparedWriter(): Promise<{
  delegation: DelegationRecord;
  plan: LaunchPlan;
}> {
  const delegation = delegate(f, "worker");
  const prepared = await f.adapter.prepare(prepareInput(f, delegation, { write: true }));
  return {
    delegation,
    plan: {
      delegationId: delegation.id,
      attemptId: delegation.attemptId,
      workspaceId: prepared.workspaceId,
    },
  };
}

function intercept(input: LaunchArgs | LaunchArgs[]): ReturnType<typeof interceptToolCall> {
  return interceptToolCall({
    toolName: "subagent_run",
    input,
    adapter: f.adapter,
    registry: f.registry,
    config: f.config,
  });
}

describe("launch interception", () => {
  it("injects the prepared workspace root and preserves unknown fields", async () => {
    const { delegation, plan } = await preparedWriter();
    const workspaceRoot = f.registry.workspaces.get(plan.workspaceId ?? "")?.path;

    const result = intercept(
      attachLaunchPlan(
        {
          agent: "worker",
          task: "implement the change",
          label: "implement change",
          context: "extra context",
          custom: { keep: true },
        },
        plan,
      ),
    );

    expect(result.decision).toBe("isolated");
    const written = result.input as LaunchArgs;
    expect(written.workspace_root).toBe(workspaceRoot);
    expect(written.context).toBe("extra context");
    expect(written.label).toBe("implement change");
    expect(written.custom).toEqual({ keep: true });
    expect(written).not.toHaveProperty(LAUNCH_PLAN_FIELD);
    expect(written).not.toHaveProperty("repository_root");
    expect(delegation.id).toBe(plan.delegationId);
  });

  it("overrides a stale workspace root instead of trusting the launch arguments", async () => {
    const { plan } = await preparedWriter();
    const workspace = f.registry.workspaces.get(plan.workspaceId ?? "");

    const result = intercept({
      ...attachLaunchPlan({ agent: "worker", task: "t", workspace_root: "/elsewhere" }, plan),
    });

    expect(result.decision).toBe("isolated");
    expect((result.input as LaunchArgs).workspace_root).toBe(workspace?.path);
  });

  it("leaves a write-capable launch that selects an independent repository untouched", async () => {
    const { plan } = await preparedWriter();
    const result = intercept(
      attachLaunchPlan({ agent: "worker", task: "t", repository_root: "/other-clone" }, plan),
    );

    // Another project is outside this plugin: nothing is injected, recorded or refused.
    expect(result.decision).toBe("allowed");
    expect(result.reason).toBeUndefined();
    const written = result.input as LaunchArgs;
    expect(written.repository_root).toBe("/other-clone");
    expect(written).not.toHaveProperty("workspace_root");
  });

  it("keeps explore on the parent and leaves its workspace root untouched", async () => {
    const result = intercept({
      agent: "explore",
      task: "map the repository",
      workspace_root: "/parent-workspace",
    });

    expect(result.decision).toBe("allowed");
    expect((result.input as LaunchArgs).workspace_root).toBe("/parent-workspace");
  });

  it("leaves verify untouched with no plan, injection or refusal whatever it carries", () => {
    const entry: LaunchArgs = {
      agent: "verify",
      task: "verify the change",
      workspace_root: "/worker-worktree",
      custom: { keep: true },
    };

    const result = intercept({ ...entry });

    expect(result.decision).toBe("allowed");
    expect(result.reason).toBeUndefined();
    expect(result.input).toEqual(entry);
  });

  it("gives every writer of one batch its own workspace", async () => {
    // A batch arrives as several calls of one message; preparation itself is serialized.
    const first = await preparedWriter();
    const second = await preparedWriter();
    const result = intercept([
      attachLaunchPlan({ agent: "worker", task: "first" }, first.plan),
      attachLaunchPlan({ agent: "worker", task: "second" }, second.plan),
    ]);

    expect(result.decision).toBe("isolated");
    const written = result.input as LaunchArgs[];
    expect(written).toHaveLength(2);
    expect(written[0]?.workspace_root).toBe(
      f.registry.workspaces.get(first.plan.workspaceId ?? "")?.path,
    );
    expect(written[1]?.workspace_root).toBe(
      f.registry.workspaces.get(second.plan.workspaceId ?? "")?.path,
    );
    expect(written[0]?.workspace_root).not.toBe(written[1]?.workspace_root);
    expect(f.registry.workspaces.list({ parentWorkspaceId: f.parent.id })).toHaveLength(2);
  });

  it("leaves an agent it does not manage untouched in strict mode", () => {
    const entry = {
      agent: "helper",
      task: "do writing",
      workspace_root: "/parent-workspace",
    };

    const result = intercept({ ...entry });

    expect(result.decision).toBe("allowed");
    expect(result.reason).toBeUndefined();
    expect(result.input).toEqual(entry);
  });

  it("never launches a writer without a prepared workspace", () => {
    const orphan = intercept({ agent: "worker", task: "t" });
    const unregistered = intercept(
      attachLaunchPlan(
        { agent: "worker", task: "t" },
        { delegationId: "missing-delegation", workspaceId: "missing-workspace" },
      ),
    );

    expect(orphan.decision).toBe("blocked");
    expect(orphan.reason).toMatch(/no isolated workspace/);
    expect(unregistered.decision).toBe("blocked");
    expect(unregistered.reason).toMatch(/not registered/);
  });

  it("never launches a nested writer in the nested parent's workspace", () => {
    const result = intercept(
      attachLaunchPlan(
        { agent: "worker", task: "nested write" },
        { delegationId: "delegation", workspaceId: null, nested: true },
      ),
    );

    expect(result.decision).toBe("blocked");
    expect(result.reason).toMatch(/no isolated workspace/);
  });

  it("leaves a continuation to the workspace correlated with the delegation", () => {
    delegate(f, "worker", { taskId: "task-1" });
    const result = interceptToolCall({
      toolName: "subagent_continue",
      input: { task_id: "task-1", prompt: "finish the review", mode: "task" },
      adapter: f.adapter,
      registry: f.registry,
      config: f.config,
    });

    expect(result.decision).toBe("allowed");
    expect(result.input).toEqual({ task_id: "task-1", prompt: "finish the review", mode: "task" });
  });

  it("leaves a continuation whose delegation is unknown untouched", () => {
    const result = interceptToolCall({
      toolName: "subagent_continue",
      input: { task_id: "task-absent", prompt: "continue" },
      adapter: f.adapter,
      registry: f.registry,
      config: f.config,
    });

    expect(result.decision).toBe("allowed");
    expect(result.input).toEqual({ task_id: "task-absent", prompt: "continue" });
  });

  it("leaves a tool the adapter does not bind untouched", () => {
    const entry = { agent: "worker", task: "t", custom: 1 };
    const result = interceptToolCall({
      toolName: "bash",
      input: entry,
      adapter: f.adapter,
      registry: f.registry,
      config: f.config,
    });

    expect(result.decision).toBe("allowed");
    expect(result.input).toEqual(entry);
  });
});

describe("launch interception outside strict mode", () => {
  beforeEach(async () => {
    await f.cleanup();
    f = await setupAdapter({ strict: false });
  });

  it("leaves an agent it does not manage untouched", () => {
    const result = intercept({ agent: "helper", task: "do writing" });

    expect(result.decision).toBe("allowed");
    expect(result.reason).toBeUndefined();
    expect(result.input).not.toHaveProperty(LAUNCH_PLAN_FIELD);
  });
});

describe("agents the plugin does not manage", () => {
  it("leaves an explore launch exactly as the model wrote it, whatever it carries", () => {
    const entry = {
      agent: "gentle-ai-explore",
      task: "map the repository",
      workspace_root: "/parent-workspace",
      repository_root: "/another-project",
    };

    const result = intercept({ ...entry });

    expect(result.decision).toBe("allowed");
    expect(result.reason).toBeUndefined();
    expect(result.input).toEqual(entry);
  });

  it("leaves review, judge and undeclared agents untouched", () => {
    for (const agent of [
      "gentle-ai-review",
      "jd-judge-a",
      "jd-judge-b",
      "worker-verify-helper",
      "my-worker",
      "an-agent-nobody-declared",
    ]) {
      const entry = {
        agent,
        task: "do the task",
        workspace_root: "/parent-workspace",
      };

      const result = intercept({ ...entry });

      expect(result.decision, agent).toBe("allowed");
      expect(result.reason, agent).toBeUndefined();
      expect(result.input, agent).toEqual(entry);
    }
  });
});

describe("batch planning", () => {
  it("plans one workspace per entry and none for read-only exploration", async () => {
    const { plan } = await preparedWriter();
    const planned = batchPlan({
      input: [
        attachLaunchPlan({ agent: "worker", task: "first" }, plan),
        { agent: "explore", task: "second" },
      ],
      adapter: f.adapter,
    });

    expect(planned).toHaveLength(2);
    expect(planned[0]?.agentIndex).toBe(0);
    expect(planned[0]?.role).toBe("worker");
    expect(planned[0]?.workspaceId).toBe(plan.workspaceId);
    expect(planned[1]?.role).toBe("explore");
    expect(planned[1]?.workspaceId).toBeNull();
  });

  it("makes a nested delegation inherit the immediate parent workspace", async () => {
    const { delegation, plan } = await preparedWriter();
    const nested = {
      ...plan,
      nested: true,
      parentWorkspaceId: f.parent.id,
    } satisfies LaunchPlan;
    const planned: PlannedAgentView[] = batchPlan({
      input: [
        attachLaunchPlan({ agent: "worker", task: "nested write" }, nested),
        attachLaunchPlan({ agent: "explore", task: "nested read" }, nested),
      ],
      adapter: f.adapter,
    });

    expect(planned[0]?.nested).toBe(true);
    expect(planned[0]?.parentWorkspaceId).toBe(f.parent.id);
    expect(planned[0]?.workspaceId).toBe(plan.workspaceId);
    expect(planned[0]?.delegationId).toBe(delegation.id);
    expect(planned[1]?.role).toBe("explore");
    expect(planned[1]?.workspaceId).toBeNull();
    expect(planned[1]?.parentWorkspaceId).toBe(f.parent.id);
  });
});

type PlannedAgentView = ReturnType<typeof batchPlan>[number];
