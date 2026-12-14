import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { childPlans } from "../../../lib/cleanup/children.ts";
import { executeCleanup } from "../../../lib/cleanup/execute.ts";
import { previewCleanup } from "../../../lib/cleanup/preview.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { writeFileAt } from "../git/helpers.ts";
import { type CleanupFixture, setupCleanup } from "./helpers.ts";

let fixture: CleanupFixture;
let parent: WorkspaceRecord;

beforeEach(async () => {
  fixture = await setupCleanup();
  parent = await fixture.addWorkspace({ displayName: "parent-work" });
});

afterEach(async () => {
  await fixture.cleanup();
});

/** One child worktree of the parent, with a delegation in the given integration state. */
async function child(
  options: {
    role?: "worker" | "verify";
    integration?: "pending" | "merged" | "discarded" | "conflict" | "failed";
    execution?: "running" | "succeeded";
    parentWorkspaceId?: string | null;
    delegation?: boolean;
  } = {},
): Promise<WorkspaceRecord> {
  const workspace = await fixture.addWorkspace({
    displayName: `child-${Math.random().toString(16).slice(2, 8)}`,
    kind: options.role ?? "worker",
    parentWorkspaceId:
      options.parentWorkspaceId === undefined ? parent.id : options.parentWorkspaceId,
    provenance: "delegated",
  });
  if (options.delegation !== false) {
    fixture.registry.delegations.create({
      role: options.role ?? "worker",
      parentWorkspaceId: parent.id,
      childWorkspaceId: workspace.id,
      executionStatus: options.execution ?? "succeeded",
      integrationStatus: options.integration ?? "merged",
    });
  }
  return workspace;
}

async function preview() {
  return await previewCleanup({
    registry: fixture.registry,
    config: fixture.config,
    repoPath: fixture.repo,
    scope: "project",
  });
}

describe("subagent worktree cascade", () => {
  it("lists a settled child as removable and breaks the totals down", async () => {
    const settled = await child({ integration: "merged" });

    const plans = await childPlans({
      registry: fixture.registry,
      repositoryId: fixture.repository.id,
      currentWorkspaceId: null,
      counted: null,
    });

    const plan = plans.find((row) => row.workspaceId === settled.id);
    expect(plan?.removable).toBe(true);
    expect(plan?.role).toBe("worker");
    expect(plan?.parentDisplayName).toBe("parent-work");
    expect(plan?.reasons).toEqual([]);

    const shown = await preview();
    expect(shown.totals.subagents.total).toBe(1);
    expect(shown.totals.subagents.removable).toBe(1);
    expect(shown.totals.subagents.protected).toBe(0);
  });

  it.each(["pending", "conflict", "failed"] as const)(
    "protects a child with %s changes and its parent too",
    async (integration) => {
      const blocked = await child({ integration });

      const plans = await childPlans({
        registry: fixture.registry,
        repositoryId: fixture.repository.id,
        currentWorkspaceId: null,
        counted: null,
      });
      const plan = plans.find((row) => row.workspaceId === blocked.id);
      expect(plan?.removable).toBe(false);
      expect(plan?.reasons.join(" ")).toContain(integration);
    },
  );

  it("never removes a worktree an agent is still using or one that holds a lease", async () => {
    const running = await child({ integration: "merged", execution: "running" });
    const plans = await childPlans({
      registry: fixture.registry,
      repositoryId: fixture.repository.id,
      currentWorkspaceId: null,
      counted: null,
    });
    expect(plans.find((row) => row.workspaceId === running.id)?.removable).toBe(false);
    expect(plans.find((row) => row.workspaceId === running.id)?.reasons.join(" ")).toContain(
      "still running",
    );
  });

  it("treats a child whose parent is archived as an orphan, and one with no delegation as protected", async () => {
    const orphan = await child({ integration: "discarded", parentWorkspaceId: null });
    const unknown = await child({ delegation: false });
    fixture.registry.workspaces.setLifecycle(parent.id, "archived");

    const plans = await childPlans({
      registry: fixture.registry,
      repositoryId: fixture.repository.id,
      currentWorkspaceId: null,
      counted: null,
    });

    const orphanPlan = plans.find((row) => row.workspaceId === orphan.id);
    expect(orphanPlan?.orphan).toBe(true);
    expect(orphanPlan?.removable).toBe(true);

    const unknownPlan = plans.find((row) => row.workspaceId === unknown.id);
    expect(unknownPlan?.removable).toBe(false);
    expect(unknownPlan?.reasons.join(" ")).toContain("no delegation record");
  });
});

describe("executing the cascade", () => {
  it("removes the removable child and keeps the protected one", async () => {
    const settled = await child({ integration: "merged" });
    const blocked = await child({ integration: "pending" });
    const shown = await preview();

    const summary = await executeCleanup({
      registry: fixture.registry,
      config: fixture.config,
      plan: shown,
      currentWorkspaceId: null,
    });

    expect(summary.removedSubagents).toEqual([settled.id]);
    expect(existsSync(settled.path)).toBe(false);
    expect(existsSync(blocked.path)).toBe(true);
    expect(fixture.registry.workspaces.get(settled.id)?.lifecycle).toBe("archived");
  });

  it("refuses a child whose tree changed after the preview", async () => {
    const settled = await child({ integration: "merged" });
    const shown = await preview();

    // The child gains work nobody decided on: the lifecycle removal verifies the tree against the
    // retained changeset, so the removal is refused and the directory survives.
    await writeFileAt(settled.path, "late-change.txt", "never decided\n");

    const summary = await executeCleanup({
      registry: fixture.registry,
      config: fixture.config,
      plan: shown,
      currentWorkspaceId: null,
    });

    expect(summary.removedSubagents).toEqual([]);
    expect(summary.failed.map((entry) => entry.workspaceId)).toEqual([settled.id]);
    expect(existsSync(settled.path)).toBe(true);
  });

  it("stops before acting when the signal is already aborted", async () => {
    const settled = await child({ integration: "merged" });
    const shown = await preview();
    const controller = new AbortController();
    controller.abort();

    const summary = await executeCleanup({
      registry: fixture.registry,
      config: fixture.config,
      plan: shown,
      cancel: controller.signal,
      currentWorkspaceId: null,
    });

    expect(summary.cancelled).toBe(true);
    expect(summary.removedSubagents).toEqual([]);
    expect(existsSync(settled.path)).toBe(true);
  });
});
