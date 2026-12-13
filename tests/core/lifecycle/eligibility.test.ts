import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorktree, resolveRepository } from "../../../lib/git/index.ts";
import { newId, shortId } from "../../../lib/ids.ts";
import {
  adoptExternalWorktree,
  archiveWorkspace,
  createChildWorkspace,
  createRootWorkspace,
  eligibilityForProvisionalCleanup,
  emptyWorkspaceCleanupCandidates,
} from "../../../lib/lifecycle/index.ts";
import { acquireLease, processStartMarker } from "../../../lib/registry/index.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { commitAll, git, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

/**
 * A pre-existing provisional root, seeded as a registry row the way older builds wrote it:
 * no root is created provisionally any more, but such rows must stay readable and cleanable.
 */
async function seedLegacyProvisional(extra: { provenance?: "automatic" | "manual" } = {}) {
  const info = await resolveRepository(h.repo);
  const repository = h.registry.repositories.upsert({
    commonDir: info.commonDir,
    primaryPath: info.primaryPath,
  });
  const id = newId();
  const short = shortId(id);
  const path = join(h.root, `legacy-${short}`);
  const branch = `workspace/${short}`;
  const baseRevision = (await git(h.repo, ["rev-parse", "HEAD"])).trim();
  await createWorktree({ repoPath: h.repo, path, branch, startPoint: "HEAD" });
  const gitAdminDir = (await git(path, ["rev-parse", "--absolute-git-dir"])).trim();
  h.registry.workspaces.createIntent({
    id,
    repositoryId: repository.id,
    kind: "root",
    provenance: extra.provenance ?? "automatic",
    displayName: `workspace-${short}`,
    namingSource: "provisional",
    path,
    branch,
    baseRevision,
    lifecycle: "provisional",
  });
  return h.registry.workspaces.markCreated(id, {
    gitAdminDir,
    branch,
    baseRevision,
    lifecycle: "provisional",
  });
}

async function reasonsFor(
  workspace: WorkspaceRecord,
  overrides: Record<string, unknown> = {},
): Promise<string[]> {
  const eligibility = await eligibilityForProvisionalCleanup(workspace, h.context(overrides));
  return eligibility.reasons;
}

describe("eligibilityForProvisionalCleanup", () => {
  it("accepts an unused legacy provisional workspace", async () => {
    const workspace = await seedLegacyProvisional();

    const eligibility = await eligibilityForProvisionalCleanup(workspace, h.context());

    expect(eligibility).toEqual({ eligible: true, reasons: [] });
  });

  it("excludes manual and external workspaces", async () => {
    const manual = await seedLegacyProvisional({ provenance: "manual" });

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
    const workspace = await seedLegacyProvisional();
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
    const workspace = await seedLegacyProvisional();

    const codes = await reasonsFor(workspace, { currentWorkspaceId: workspace.id });

    expect(codes).toContain("current-workspace");
  });

  it("excludes a workspace with an active lease or unknown process state", async () => {
    const leased = await seedLegacyProvisional();
    acquireLease(
      leased.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );

    expect(await reasonsFor(leased)).toContain("active-lease");

    const unknown = await seedLegacyProvisional();
    acquireLease(
      unknown.id,
      { sessionId: "session-2", pid: process.pid, startMarker: null },
      { dbPath: h.registry.dbPath },
    );

    expect(await reasonsFor(unknown)).toContain("unknown-process-state");
  });

  it("excludes a workspace with active children", async () => {
    const parent = await seedLegacyProvisional();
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
    const moving = await seedLegacyProvisional();
    h.registry.workspaces.setPendingMove(moving.id, {
      toPath: join(h.root, "elsewhere"),
      toBranch: null,
    });

    expect(await reasonsFor(moving)).toContain("pending-move");

    const moved = await seedLegacyProvisional();
    h.registry.journal.start(`repo:${moved.repositoryId}`, "workspace_external_move", {
      workspaceId: moved.id,
      fromPath: moved.path,
      toPath: join(h.root, "elsewhere"),
    });

    expect(await reasonsFor(moved)).toContain("unresolved-reconciliation");
  });

  it("excludes uncommitted work and unique commits", async () => {
    const dirty = await seedLegacyProvisional();
    await writeFileAt(dirty.path, "scratch.txt", "draft");

    expect(await reasonsFor(dirty)).toContain("uncommitted-work");

    const ahead = await seedLegacyProvisional();
    await commitAll(ahead.path, "unique");

    expect(await reasonsFor(ahead)).toContain("unique-commits");
  });

  it("excludes non-regenerable local artifacts but tolerates regenerable ones", async () => {
    await writeFileAt(h.repo, ".gitignore", "secrets/\nnode_modules/\n");
    await commitAll(h.repo, "ignore rules");
    const workspace = await seedLegacyProvisional();
    await writeFileAt(workspace.path, "node_modules/dep/index.js", "module.exports = {};\n");

    expect(await reasonsFor(workspace)).not.toContain("local-artifacts");

    await writeFileAt(workspace.path, "secrets/token", "secret\n");

    expect(await reasonsFor(workspace)).toContain("local-artifacts");
  });

  it("fails closed when the work state cannot be observed", async () => {
    const workspace = await seedLegacyProvisional();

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
    const archived = await seedLegacyProvisional();
    await archiveWorkspace(h.context({ workspaceId: archived.id }));

    expect(await reasonsFor(h.registry.workspaces.get(archived.id) as WorkspaceRecord)).toContain(
      "lifecycle:archived",
    );

    const missing = await seedLegacyProvisional();
    await rm(missing.path, { recursive: true, force: true });

    expect(await reasonsFor(h.registry.workspaces.get(missing.id) as WorkspaceRecord)).toContain(
      "lifecycle:missing",
    );
  });
});

describe("emptyWorkspaceCleanupCandidates", () => {
  it("returns only unused legacy provisionals", async () => {
    const unused = await seedLegacyProvisional();
    const used = await seedLegacyProvisional();
    const manual = await seedLegacyProvisional({ provenance: "manual" });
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

  it("never offers external or dirty legacy workspaces", async () => {
    const dirty = await seedLegacyProvisional();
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
