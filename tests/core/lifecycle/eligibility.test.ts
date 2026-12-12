import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorktree, resolveRepository } from "../../../src/core/git/index.ts";
import { newId } from "../../../src/core/ids.ts";
import {
  adoptExternalWorktree,
  archiveWorkspace,
  createChildWorkspace,
  createRootWorkspace,
  eligibilityForProvisionalCleanup,
  emptyWorkspaceCleanupCandidates,
} from "../../../src/core/lifecycle/index.ts";
import { acquireLease, processStartMarker } from "../../../src/core/registry/index.ts";
import type { WorkspaceRecord } from "../../../src/core/types.ts";
import { commitAll, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

async function seedAutomatic(extra: { provenance?: "automatic" | "manual" } = {}) {
  return createRootWorkspace(h.context({ provenance: extra.provenance ?? "automatic" }));
}

async function reasonsFor(
  workspace: WorkspaceRecord,
  overrides: Record<string, unknown> = {},
): Promise<string[]> {
  const eligibility = await eligibilityForProvisionalCleanup(workspace, h.context(overrides));
  return eligibility.reasons;
}

describe("eligibilityForProvisionalCleanup", () => {
  it("accepts an unused automatic provisional workspace", async () => {
    const workspace = await seedAutomatic();

    const eligibility = await eligibilityForProvisionalCleanup(workspace, h.context());

    expect(eligibility).toEqual({ eligible: true, reasons: [] });
  });

  it("excludes manual and external workspaces", async () => {
    const manual = await seedAutomatic({ provenance: "manual" });

    expect(await reasonsFor(manual)).toContain("provenance:manual");

    await createWorktree({
      repoPath: h.repo,
      path: join(h.root, "external"),
      branch: "external",
      startPoint: "HEAD",
    });
    const external = await adoptExternalWorktree(h.context({ path: join(h.root, "external") }));

    expect(await reasonsFor(external)).toContain("provenance:external");
  });

  it("excludes identified workspaces", async () => {
    const workspace = await seedAutomatic();
    h.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: "odd/tasks/work.md", aliases: [] },
    });
    const identified = h.registry.workspaces.get(workspace.id) as WorkspaceRecord;

    expect(await reasonsFor(identified)).toContain("identity:identified");
  });

  it("excludes the protected primary checkout", async () => {
    const info = await resolveRepository(h.repo);
    const repository = h.registry.repositories.upsert({
      commonDir: info.commonDir,
      primaryPath: info.primaryPath,
    });
    const id = newId();
    h.registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: "root",
      provenance: "automatic",
      displayName: "primary",
      path: info.primaryPath,
      lifecycle: "provisional",
    });
    const primary = h.registry.workspaces.markCreated(id, {
      gitAdminDir: null,
      lifecycle: "provisional",
    });

    expect(await reasonsFor(primary)).toContain("primary-checkout");
  });

  it("excludes worker and verify children", async () => {
    const parent = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const child = await createChildWorkspace(
      h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
    );

    expect(await reasonsFor(child as WorkspaceRecord)).toContain("kind:worker-verify");
    expect(await reasonsFor(child as WorkspaceRecord)).toContain("child-workspace");
  });

  it("excludes the currently bound workspace", async () => {
    const workspace = await seedAutomatic();

    const codes = await reasonsFor(workspace, { currentWorkspaceId: workspace.id });

    expect(codes).toContain("current-workspace");
  });

  it("excludes a workspace with an active lease or unknown process state", async () => {
    const leased = await seedAutomatic();
    acquireLease(
      leased.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );

    expect(await reasonsFor(leased)).toContain("active-lease");

    const unknown = await seedAutomatic();
    acquireLease(
      unknown.id,
      { sessionId: "session-2", pid: process.pid, startMarker: null },
      { dbPath: h.registry.dbPath },
    );

    expect(await reasonsFor(unknown)).toContain("unknown-process-state");
  });

  it("excludes a workspace with active children", async () => {
    const parent = await seedAutomatic();
    const delegation = h.registry.delegations.create({
      role: "verify",
      parentWorkspaceId: parent.id,
    });
    await createChildWorkspace(
      h.context({ parentWorkspaceId: parent.id, role: "verify", delegationId: delegation.id }),
    );

    expect(await reasonsFor(parent)).toContain("active-children");
  });

  it("excludes pending moves and unresolved reconciliations", async () => {
    const moving = await seedAutomatic();
    h.registry.workspaces.setPendingMove(moving.id, {
      toPath: join(h.root, "elsewhere"),
      toBranch: null,
    });

    expect(await reasonsFor(moving)).toContain("pending-move");

    const moved = await seedAutomatic();
    h.registry.journal.start(`repo:${moved.repositoryId}`, "workspace_external_move", {
      workspaceId: moved.id,
      fromPath: moved.path,
      toPath: join(h.root, "elsewhere"),
    });

    expect(await reasonsFor(moved)).toContain("unresolved-reconciliation");
  });

  it("excludes uncommitted work and unique commits", async () => {
    const dirty = await seedAutomatic();
    await writeFileAt(dirty.path, "scratch.txt", "draft");

    expect(await reasonsFor(dirty)).toContain("uncommitted-work");

    const ahead = await seedAutomatic();
    await commitAll(ahead.path, "unique");

    expect(await reasonsFor(ahead)).toContain("unique-commits");
  });

  it("excludes non-regenerable local artifacts but tolerates regenerable ones", async () => {
    await writeFileAt(h.repo, ".gitignore", "secrets/\nnode_modules/\n");
    await commitAll(h.repo, "ignore rules");
    const workspace = await seedAutomatic();
    await writeFileAt(workspace.path, "node_modules/dep/index.js", "module.exports = {};\n");

    expect(await reasonsFor(workspace)).not.toContain("local-artifacts");

    await writeFileAt(workspace.path, "secrets/token", "secret\n");

    expect(await reasonsFor(workspace)).toContain("local-artifacts");
  });

  it("fails closed when the work state cannot be observed", async () => {
    const workspace = await seedAutomatic();

    const codes = await reasonsFor(workspace, {
      git: {
        statusFacts: async () => {
          throw new Error("git status unavailable");
        },
      },
    });

    expect(codes).toContain("unknown-work-state");
  });

  it("excludes archived and missing workspaces", async () => {
    const archived = await seedAutomatic();
    await archiveWorkspace(h.context({ workspaceId: archived.id }));

    expect(await reasonsFor(h.registry.workspaces.get(archived.id) as WorkspaceRecord)).toContain(
      "lifecycle:archived",
    );

    const missing = await seedAutomatic();
    await rm(missing.path, { recursive: true, force: true });

    expect(await reasonsFor(h.registry.workspaces.get(missing.id) as WorkspaceRecord)).toContain(
      "lifecycle:missing",
    );
  });
});

describe("emptyWorkspaceCleanupCandidates", () => {
  it("returns only unused automatic provisionals", async () => {
    const unused = await seedAutomatic();
    const used = await seedAutomatic();
    const manual = await seedAutomatic({ provenance: "manual" });
    const session = h.registry.sessions.upsert({
      id: "session-meaningful",
      repositoryId: used.repositoryId,
      meaningful: true,
      name: "Real conversation",
    });
    h.registry.associations.append({
      sessionId: session.id,
      workspaceId: used.id,
      cwd: used.path,
    });

    const candidates = await emptyWorkspaceCleanupCandidates(h.context());
    const ids = candidates.map((candidate) => candidate.workspace.id);

    expect(ids).toEqual([unused.id]);
    expect(ids).not.toContain(used.id);
    expect(ids).not.toContain(manual.id);
  });

  it("never offers external or dirty automatic workspaces", async () => {
    const dirty = await seedAutomatic();
    await writeFileAt(dirty.path, "work-in-progress.txt", "draft");
    await createWorktree({
      repoPath: h.repo,
      path: join(h.root, "external-cleanup"),
      branch: "external-cleanup",
      startPoint: "HEAD",
    });
    await adoptExternalWorktree(h.context({ path: join(h.root, "external-cleanup") }));

    const candidates = await emptyWorkspaceCleanupCandidates(h.context());

    expect(candidates).toHaveLength(0);
  });
});
