import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  attachLaunchPlan,
  interceptToolCall,
  LAUNCH_PLAN_FIELD,
  type LaunchArgs,
  type LaunchPlan,
} from "../../../src/core/adapter/index.ts";
import { type AdapterFixture, delegate, prepareInput, setupAdapter } from "./helpers.ts";

let f: AdapterFixture;

beforeEach(async () => {
  f = await setupAdapter();
});

afterEach(async () => {
  await f.cleanup();
});

function intercept(
  input: LaunchArgs | LaunchArgs[],
  preserved?: readonly number[],
  config = f.config,
): ReturnType<typeof interceptToolCall> {
  return interceptToolCall({
    toolName: "subagent_run",
    input,
    adapter: f.adapter,
    registry: f.registry,
    config,
    ...(preserved === undefined ? {} : { preserved }),
  });
}

async function writerPlan(): Promise<LaunchPlan> {
  const delegation = delegate(f, "worker");
  const prepared = await f.adapter.prepare(prepareInput(f, delegation, { write: true }));
  return {
    delegationId: delegation.id,
    attemptId: delegation.attemptId,
    workspaceId: prepared.workspaceId,
  };
}

describe("launches that select their own worktree", () => {
  it("leaves a repository root launch exactly as the model wrote it", async () => {
    const plan = await writerPlan();

    const result = intercept(
      attachLaunchPlan(
        { agent: "worker", task: "explore another project", repository_root: "/other-project" },
        plan,
      ),
    );

    expect(result.decision).toBe("allowed");
    expect(result.reason).toBeUndefined();
    expect(result.input).toEqual({
      agent: "worker",
      task: "explore another project",
      repository_root: "/other-project",
    });
  });

  it("leaves a repository root launch untouched outside strict mode too", () => {
    const result = intercept(
      { agent: "worker", task: "other project", repository_root: "/other-project" },
      undefined,
      { ...f.config, strict: false },
    );

    expect(result.decision).toBe("allowed");
    expect(result.reason).toBeUndefined();
    expect((result.input as LaunchArgs).repository_root).toBe("/other-project");
  });

  it("never refuses a batch whose entries all delegate to another project", () => {
    const result = intercept([
      { agent: "worker", task: "one", repository_root: "/other" },
      { agent: "verify", task: "two", repository_root: "/other" },
    ]);

    expect(result.decision).toBe("allowed");
    expect(result.reason).toBeUndefined();
    expect(result.input).toEqual([
      { agent: "worker", task: "one", repository_root: "/other" },
      { agent: "verify", task: "two", repository_root: "/other" },
    ]);
  });

  it("isolates the writers of a batch that also carries a repository root", async () => {
    const plan = await writerPlan();

    const result = intercept([
      { agent: "worker", task: "other project", repository_root: "/other" },
      attachLaunchPlan({ agent: "worker", task: "isolated" }, plan),
    ]);

    expect(result.decision).toBe("isolated");
    const written = result.input as LaunchArgs[];
    expect(written[0]).toEqual({
      agent: "worker",
      task: "other project",
      repository_root: "/other",
    });
    expect(written[1]?.workspace_root).toBe(
      f.registry.workspaces.get(plan.workspaceId ?? "")?.path,
    );
    expect(written[1]).not.toHaveProperty("repository_root");
  });

  it("leaves an entry the runtime preserved untouched instead of refusing it", () => {
    const entry: LaunchArgs = {
      agent: "worker",
      task: "run in the named worktree",
      workspace_root: "/elsewhere/worktree",
    };

    const result = intercept([entry], [0]);

    expect(result.decision).toBe("allowed");
    expect(result.reason).toBeUndefined();
    expect(result.input).toEqual([
      { agent: "worker", task: "run in the named worktree", workspace_root: "/elsewhere/worktree" },
    ]);
  });

  it("still isolates the siblings of a preserved entry", async () => {
    const plan = await writerPlan();

    const result = intercept(
      [
        { agent: "worker", task: "outside the clone", workspace_root: "/elsewhere" },
        attachLaunchPlan({ agent: "worker", task: "isolated" }, plan),
      ],
      [0],
    );

    expect(result.decision).toBe("isolated");
    const written = result.input as LaunchArgs[];
    expect(written[0]?.workspace_root).toBe("/elsewhere");
    expect(written[1]?.workspace_root).toBe(
      f.registry.workspaces.get(plan.workspaceId ?? "")?.path,
    );
  });

  it("still refuses a write-capable entry the runtime did not preserve", () => {
    const result = intercept([{ agent: "worker", task: "unisolated" }]);

    expect(result.decision).toBe("blocked");
    expect(result.reason).toMatch(/no isolated workspace/);
    expect(result.input).toEqual([{ agent: "worker", task: "unisolated" }]);
    expect((result.input as LaunchArgs[])[0]).not.toHaveProperty(LAUNCH_PLAN_FIELD);
  });
});
