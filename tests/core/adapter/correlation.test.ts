import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AdapterFixture, delegate, setupAdapter } from "./helpers.ts";

let f: AdapterFixture;

beforeEach(async () => {
  f = await setupAdapter();
});

afterEach(async () => {
  await f.cleanup();
});

describe("result correlation", () => {
  it("keeps the native task id and the internal attempt id together", () => {
    const delegation = delegate(f, "worker", { taskId: "task-7", integrationStatus: "pending" });

    const observation = f.adapter.observe({
      registry: f.registry,
      result: {
        content: [{ type: "text", text: "Subagent worker finished." }],
        details: { gentleAgents: { taskId: "task-7", agent: "worker", status: "completed" } },
      },
    });

    expect(observation.delegationId).toBe(delegation.id);
    expect(observation.attemptId).toBe(delegation.attemptId);
    expect(observation.taskId).toBe("task-7");
    expect(observation.correlated).toBe(true);
    expect(observation.executionStatus).toBe("succeeded");
    const stored = f.registry.delegations.getByTaskId("task-7");
    expect(stored?.id).toBe(delegation.id);
    expect(stored?.attemptId).toBe(delegation.attemptId);
    expect(stored?.executionStatus).toBe("succeeded");
  });

  it("correlates a background result message the same way", () => {
    const delegation = delegate(f, "worker", { taskId: "task-8" });

    const observation = f.adapter.observe({
      registry: f.registry,
      result: { gentleAgents: { taskId: "task-8", status: "cancelled" } },
    });

    expect(observation.delegationId).toBe(delegation.id);
    expect(observation.executionStatus).toBe("cancelled");
  });

  it("maps native statuses without guessing unknown ones", () => {
    const delegation = delegate(f, "worker", { taskId: "task-9" });
    const running = f.adapter.observe({
      registry: f.registry,
      delegationId: delegation.id,
      result: { details: { gentleAgents: { taskId: "task-9", status: "running" } } },
    });
    const unknown = f.adapter.observe({
      registry: f.registry,
      delegationId: delegation.id,
      result: { details: { gentleAgents: { taskId: "task-9", status: "unheard-of" } } },
    });

    expect(running.executionStatus).toBe("running");
    expect(unknown.executionStatus).toBe("running");
  });

  it("reports an unattached native task id without inventing a delegation", () => {
    const delegation = delegate(f, "worker");

    const observation = f.adapter.observe({
      registry: f.registry,
      delegationId: delegation.id,
      result: { details: { gentleAgents: { taskId: "task-10", status: "running" } } },
    });

    expect(observation.delegationId).toBe(delegation.id);
    expect(observation.taskId).toBe("task-10");
    expect(observation.correlated).toBe(false);
    expect(f.registry.delegations.getByTaskId("task-10")).toBeNull();
  });
});

describe("execution and integration stay separate", () => {
  it("never reports a completed but unintegrated result as merged", () => {
    const delegation = delegate(f, "worker", { taskId: "task-11", integrationStatus: "pending" });

    const observation = f.adapter.observe({
      registry: f.registry,
      result: { details: { gentleAgents: { taskId: "task-11", status: "completed" } } },
    });

    expect(observation.executionStatus).toBe("succeeded");
    expect(observation.integrationStatus).toBe("pending");
    expect(observation.integrationStatus).not.toBe("merged");
    const stored = f.registry.delegations.get(delegation.id);
    expect(stored?.executionStatus).toBe("succeeded");
    expect(stored?.integrationStatus).toBe("pending");
  });

  it("records the integration verdict the reconciler reports", () => {
    const delegation = delegate(f, "worker", { integrationStatus: "integrating" });

    const publication = f.adapter.publishIntegration({
      registry: f.registry,
      delegationId: delegation.id,
      status: "merged",
      sourceRevision: "worker-tree",
      targetRevision: "parent-head",
    });

    expect(publication.integration.status).toBe("merged");
    expect(publication.integration.delegationId).toBe(delegation.id);
    expect(publication.integration.sourceRevision).toBe("worker-tree");
    expect(publication.delegation.integrationStatus).toBe("merged");
    expect(publication.delegation.executionStatus).toBe(delegation.executionStatus);
  });

  it("records a conflict verdict without touching execution status", () => {
    const delegation = delegate(f, "worker", { integrationStatus: "pending" });

    const publication = f.adapter.publishIntegration({
      registry: f.registry,
      delegationId: delegation.id,
      status: "conflict",
    });

    expect(publication.delegation.integrationStatus).toBe("conflict");
    expect(publication.delegation.executionStatus).toBe("queued");
  });

  it("cancels execution without rewriting integration state", () => {
    const delegation = delegate(f, "worker", { taskId: "task-12", integrationStatus: "pending" });

    const outcome = f.adapter.cancel({ registry: f.registry, taskId: "task-12" });

    expect(outcome.delegation?.id).toBe(delegation.id);
    expect(outcome.executionStatus).toBe("cancelled");
    expect(outcome.integrationStatus).toBe("pending");
    expect(f.registry.delegations.get(delegation.id)?.integrationStatus).toBe("pending");
  });

  it("does not relabel a finished task as cancelled", () => {
    const delegation = delegate(f, "worker", { taskId: "task-13" });
    f.registry.delegations.setExecutionStatus(delegation.id, "succeeded");

    const outcome = f.adapter.cancel({ registry: f.registry, taskId: "task-13" });
    const unknown = f.adapter.cancel({ registry: f.registry, taskId: "task-absent" });

    expect(outcome.executionStatus).toBe("succeeded");
    expect(unknown.delegation).toBeNull();
    expect(unknown.executionStatus).toBeNull();
  });
});
