import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { continuationPlan } from "../../../src/core/adapter/index.ts";
import { type AdapterFixture, delegate, prepareInput, setupAdapter } from "./helpers.ts";

let f: AdapterFixture;

beforeEach(async () => {
  f = await setupAdapter();
});

afterEach(async () => {
  await f.cleanup();
});

/** A worker delegation with a prepared child workspace. */
async function retainedWorker(): Promise<{ delegationId: string; workspaceRoot: string }> {
  const delegation = delegate(f, "worker");
  const prepared = await f.adapter.prepare(prepareInput(f, delegation, { write: true }));
  if (prepared.workspaceRoot === null) throw new Error("expected a prepared workspace");
  return { delegationId: delegation.id, workspaceRoot: prepared.workspaceRoot };
}

describe("continuation", () => {
  it("recreates the workspace from the parent once the prior changes are integrated", async () => {
    const { delegationId, workspaceRoot } = await retainedWorker();
    f.registry.delegations.setIntegrationStatus(delegationId, "merged");

    const plan = continuationPlan({ registry: f.registry, delegationId });

    expect(plan.action).toBe("recreate");
    expect(plan.workspaceRoot).toBe(workspaceRoot);
    expect(plan.notice).toContain(workspaceRoot);
    expect(plan.notice).toMatch(/stale/);
  });

  it.each(["pending", "integrating", "conflict", "failed"] as const)(
    "resumes the retained workspace while integration is %s",
    async (status) => {
      const { delegationId, workspaceRoot } = await retainedWorker();
      f.registry.delegations.setIntegrationStatus(delegationId, status);

      const plan = continuationPlan({ registry: f.registry, delegationId });

      expect(plan.action).toBe("resume");
      expect(plan.workspaceRoot).toBe(workspaceRoot);
      expect(plan.reason).toContain(status);
      expect(plan.notice).toMatch(/stale/);
    },
  );

  it.each(["not_applicable", "discarded"] as const)(
    "recreates the workspace when the prior attempt is %s",
    async (status) => {
      const { delegationId } = await retainedWorker();
      f.registry.delegations.setIntegrationStatus(delegationId, status);

      expect(continuationPlan({ registry: f.registry, delegationId }).action).toBe("recreate");
    },
  );

  it("honours an explicit prior integration verdict", async () => {
    const { delegationId } = await retainedWorker();
    f.registry.delegations.setIntegrationStatus(delegationId, "merged");

    const plan = continuationPlan({
      registry: f.registry,
      delegationId,
      priorIntegration: "conflict",
    });

    expect(plan.action).toBe("resume");
  });

  it("reports an unavailable workspace for a delegation without one", () => {
    const delegation = delegate(f, "worker");
    const plan = continuationPlan({ registry: f.registry, delegationId: delegation.id });
    const missing = continuationPlan({ registry: f.registry, delegationId: "absent" });

    expect(plan.action).toBe("unavailable");
    expect(plan.workspaceRoot).toBeNull();
    expect(plan.notice).toMatch(/stale/);
    expect(missing.action).toBe("unavailable");
    expect(missing.reason).toMatch(/not found/);
  });

  it("recreates a fresh workspace and re-correlates the same delegation", async () => {
    const { delegationId } = await retainedWorker();
    const prior = f.registry.delegations.get(delegationId);
    f.registry.delegations.setIntegrationStatus(delegationId, "merged");

    const plan = await f.adapter.continue({ ...f.context(), delegationId });

    expect(plan.action).toBe("recreate");
    expect(plan.attemptId).toBe(prior?.attemptId);
    expect(plan.workspaceId).not.toBe(prior?.childWorkspaceId);
    expect(existsSync(plan.workspaceRoot ?? "")).toBe(true);
    expect(plan.notice).toContain(plan.workspaceRoot ?? "");
    expect(plan.notice).toMatch(/stale/);
    expect(f.registry.delegations.get(delegationId)?.childWorkspaceId).toBe(plan.workspaceId);
  });

  it("resumes without creating a second workspace while work is unintegrated", async () => {
    const { delegationId, workspaceRoot } = await retainedWorker();
    f.registry.delegations.setIntegrationStatus(delegationId, "pending");

    const plan = await f.adapter.continue({ ...f.context(), delegationId });

    expect(plan.action).toBe("resume");
    expect(plan.workspaceRoot).toBe(workspaceRoot);
    expect(f.registry.workspaces.list({ parentWorkspaceId: f.parent.id })).toHaveLength(1);
  });
});
