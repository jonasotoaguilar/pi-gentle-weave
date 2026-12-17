import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeCleanup, previewCleanup } from "../../../lib/cleanup/index.ts";
import { forceCloseWorkspace, inspectWorkspaceLoss } from "../../../lib/lifecycle/index.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { commitAll, git, tryGit } from "../git/helpers.ts";
import { type CleanupFixture, dirtyWorkspace, setupCleanup } from "./helpers.ts";

let fixture: CleanupFixture;

beforeEach(async () => {
  fixture = await setupCleanup();
});

afterEach(async () => {
  await fixture.cleanup();
});

interface LossFixture {
  workspace: WorkspaceRecord;
  child: WorkspaceRecord;
  sessionId: string;
  branch: string;
}

async function lossyWorkspace(): Promise<LossFixture> {
  const workspace = await fixture.addWorkspace({ displayName: "root-work" });
  const branch = String(workspace.branch);
  await commitAll(workspace.path, "unique work");
  await dirtyWorkspace(workspace.path);
  const child = await fixture.addWorkspace({
    displayName: "child-work",
    kind: "worker",
    parentWorkspaceId: workspace.id,
    provenance: "delegated",
  });
  fixture.registry.delegations.create({
    role: "worker",
    parentWorkspaceId: workspace.id,
    childWorkspaceId: child.id,
    executionStatus: "succeeded",
    integrationStatus: "pending",
  });
  fixture.registry.integrations.create({
    workspaceId: child.id,
    status: "pending",
  });
  const session = fixture.addSession(workspace.id, { name: "kept conversation" });
  return { workspace, child, sessionId: session.id, branch };
}

describe("force close core", () => {
  it("reports the loss and force-closes the workspace, cascading isolated children", async () => {
    const { workspace, child, sessionId, branch } = await lossyWorkspace();

    const loss = await inspectWorkspaceLoss({
      registry: fixture.registry,
      workspaceId: workspace.id,
    });
    expect(loss).toMatchObject({
      dirty: true,
      untracked: true,
      uniqueCommits: 1,
      isolatedChildren: 1,
      pendingIntegrations: 1,
    });
    expect(loss.dirtyFiles).toBeGreaterThanOrEqual(1);
    expect(loss.untrackedFiles).toBeGreaterThanOrEqual(1);
    expect(loss.hasLoss).toBe(true);

    const result = await forceCloseWorkspace({
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      workspaceId: workspace.id,
    });

    expect(result.removedPath).toBe(workspace.path);
    expect(result.removedChildren).toEqual([child.id]);
    expect(result.workspace.closed).toBe(true);
    expect(result.workspace.lifecycle).toBe("archived");
    expect(existsSync(workspace.path)).toBe(false);
    expect(existsSync(child.path)).toBe(false);
    // Branches are kept.
    expect(await tryGit(fixture.repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).not.toBe(
      null,
    );
    // Session associations and the ODD/workspace record survive.
    expect(fixture.registry.associations.listForWorkspace(workspace.id)).toHaveLength(1);
    expect(fixture.registry.associations.currentWorkspaceForSession(sessionId)).toBe(workspace.id);
    expect(fixture.registry.sessions.get(sessionId)?.name).toBe("kept conversation");
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
    // Pending integrations are discarded, never left waiting on a closed workspace.
    expect(fixture.registry.integrations.listForWorkspace(child.id)[0]?.status).toBe("discarded");
  });
});

describe("cleanup force parity", () => {
  it("previews the losses and executes the force cascade, keeping sessions and branches", async () => {
    const { workspace, child, sessionId, branch } = await lossyWorkspace();

    const clean = await previewCleanup({
      scope: "project",
      mode: "clean",
      repoPath: fixture.repo,
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
    });
    const cleanRoot = clean.groups[0]?.workspaces.find((plan) => plan.workspaceId === workspace.id);
    expect(cleanRoot?.removable).toBe(false);
    expect(cleanRoot?.reasons.join(" ")).toContain("uncommitted");

    const forced = await previewCleanup({
      scope: "project",
      mode: "force",
      repoPath: fixture.repo,
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
    });
    const forcedRoot = forced.groups[0]?.workspaces.find(
      (plan) => plan.workspaceId === workspace.id,
    );
    expect(forcedRoot?.removable).toBe(true);
    expect(forcedRoot?.uniqueCommits).toBe(1);
    expect(forcedRoot?.isolatedChildren).toBe(1);
    expect(forcedRoot?.pendingIntegrations).toBeGreaterThanOrEqual(1);
    expect(forcedRoot?.loss?.hasLoss).toBe(true);

    const summary = await executeCleanup({
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      plan: forced,
      mode: "force",
    });

    expect(summary.failed).toEqual([]);
    expect(summary.removedWorkspaces).toContain(workspace.id);
    expect(existsSync(workspace.path)).toBe(false);
    expect(existsSync(child.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
    expect(fixture.registry.associations.currentWorkspaceForSession(sessionId)).toBe(workspace.id);
    expect(await tryGit(fixture.repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).not.toBe(
      null,
    );
  });

  it("executes a force preview as force when the panel token labels it clean (panel X parity)", async () => {
    const { workspace, child } = await lossyWorkspace();
    const forced = await previewCleanup({
      scope: "project",
      mode: "force",
      only: [workspace.id],
      repoPath: fixture.repo,
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
    });
    expect(forced.groups[0]?.workspaces.map((plan) => plan.workspaceId)).toEqual([workspace.id]);
    expect(forced.groups[0]?.workspaces[0]?.removable).toBe(true);

    // The panel passes `clean` for a non-dirty preview token; the force preview still rules.
    const summary = await executeCleanup({
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      plan: forced,
      mode: "clean",
    });
    expect(summary.failed).toEqual([]);
    expect(summary.removedWorkspaces).toEqual([workspace.id]);
    expect(existsSync(workspace.path)).toBe(false);
    expect(existsSync(child.path)).toBe(false);
  });

  it("does not list an external root as removable and revalidates before execute", async () => {
    const external = await fixture.addWorkspace({
      displayName: "external-work",
      provenance: "external",
    });
    const preview = await previewCleanup({
      scope: "project",
      mode: "force",
      repoPath: fixture.repo,
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
    });
    const plan = preview.groups[0]?.workspaces.find((entry) => entry.workspaceId === external.id);
    expect(plan?.removable).toBe(false);
    expect(plan?.reasons.join(" ")).toContain("external");

    // A stale plan claiming it is removable is revalidated and skipped, never failed.
    if (plan !== undefined) plan.removable = true;
    const summary = await executeCleanup({
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      plan: preview,
      mode: "force",
    });
    expect(summary.removedWorkspaces).toEqual([]);
    expect(summary.skipped.map((entry) => entry.workspaceId)).toContain(external.id);
    expect(existsSync(external.path)).toBe(true);
    expect(await git(external.path, ["status", "--porcelain"])).toBe("");
  });

  it("skips worktrees with a live session in clean and force cleanup", async () => {
    const workspace = await fixture.addWorkspace({ displayName: "busy-work" });
    await dirtyWorkspace(workspace.path);

    for (const mode of ["clean", "force"] as const) {
      const preview = await previewCleanup({
        scope: "project",
        mode,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
        liveSessionPaths: [workspace.path],
      });
      const plan = preview.groups[0]?.workspaces.find(
        (entry) => entry.workspaceId === workspace.id,
      );
      expect(plan?.removable).toBe(false);
      expect(plan?.reasons.join(" ")).toContain("open session");
      expect(preview.totals.workspaces.removable).toBe(0);
    }

    const forced = await previewCleanup({
      scope: "project",
      mode: "force",
      repoPath: fixture.repo,
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      liveSessionPaths: [workspace.path],
    });
    const summary = await executeCleanup({
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      plan: forced,
      mode: "force",
      liveSessionPaths: [workspace.path],
    });
    expect(summary.removedWorkspaces).not.toContain(workspace.id);
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("skips an isolated child with a live session together with its parent even in force", async () => {
    const { workspace, child } = await lossyWorkspace();
    const preview = await previewCleanup({
      scope: "project",
      mode: "force",
      repoPath: fixture.repo,
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      liveSessionPaths: [child.path],
    });
    const parentPlan = preview.groups[0]?.workspaces.find(
      (plan) => plan.workspaceId === workspace.id,
    );
    const childPlan = preview.groups[0]?.children.find((plan) => plan.workspaceId === child.id);
    expect(parentPlan?.removable).toBe(false);
    expect(parentPlan?.reasons.join(" ")).toContain("isolated child");
    expect(childPlan?.removable).toBe(false);
    expect(childPlan?.reasons.join(" ")).toContain("open session");
    expect(preview.totals.workspaces.removable).toBe(0);
    expect(preview.totals.subagents.removable).toBe(0);

    const summary = await executeCleanup({
      registry: fixture.registry,
      config: fixture.config,
      lockDir: fixture.stateDir,
      plan: preview,
      mode: "force",
      liveSessionPaths: [child.path],
    });
    expect(summary.removedWorkspaces).not.toContain(workspace.id);
    expect(summary.removedSubagents).not.toContain(child.id);
    expect(existsSync(workspace.path)).toBe(true);
    expect(existsSync(child.path)).toBe(true);
  });
});
