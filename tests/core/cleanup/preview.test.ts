import { link, mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { previewCleanup } from "../../../lib/cleanup/index.ts";
import { measureWorkspaceBytes } from "../../../lib/cleanup/measure.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { git } from "../git/helpers.ts";
import { type CleanupFixture, setupCleanup } from "./helpers.ts";

/** A settled delegated worktree of `parent`: its result was merged, so cleanup may remove it. */
async function settledChild(
  fixture: CleanupFixture,
  parent: WorkspaceRecord,
  name: string,
): Promise<WorkspaceRecord> {
  const workspace = await fixture.addWorkspace({
    displayName: name,
    kind: "worker",
    parentWorkspaceId: parent.id,
    provenance: "delegated",
  });
  fixture.registry.delegations.create({
    role: "worker",
    parentWorkspaceId: parent.id,
    childWorkspaceId: workspace.id,
    executionStatus: "succeeded",
    integrationStatus: "merged",
  });
  return workspace;
}

describe("previewCleanup: project scope", () => {
  it("skips a repository that is not registered", async () => {
    const fixture = await setupCleanup();
    try {
      const repo = join(fixture.root, "unregistered");
      await mkdir(repo, { recursive: true });
      await git(repo, ["init", "-q", "-b", "main"]);
      const preview = await previewCleanup({
        scope: "project",
        repoPath: repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });
      expect(preview.groups).toHaveLength(1);
      expect(preview.groups[0]?.children).toEqual([]);
      expect(preview.groups[0]?.skippedRepos[0]?.reason).toContain("not registered");
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("measureWorkspaceBytes", () => {
  it("returns null when the size is not reliably measurable", async () => {
    const fixture = await setupCleanup();
    try {
      expect(await measureWorkspaceBytes(join(fixture.stateDir, "absent"))).toBeNull();
      await writeFile(join(fixture.stateDir, "plain-file"), "x");
      expect(await measureWorkspaceBytes(join(fixture.stateDir, "plain-file"))).toBeNull();
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("previewCleanup: global scope", () => {
  it("enumerates the durable registry and skips a missing repository", async () => {
    const fixture = await setupCleanup();
    try {
      const parent = await fixture.addWorkspace({ displayName: "good-ws" });
      const settled = await settledChild(fixture, parent, "good-child");
      const gone = join(fixture.root, "gone-repository");
      const missing = fixture.addRepository(gone, join(gone, ".git"));

      const preview = await previewCleanup({
        scope: "global",
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      expect(preview.totals.repositories).toBe(2);
      const ok = preview.groups.find((group) => group.repositoryId === fixture.repository.id);
      expect(ok?.children.map((plan) => plan.workspaceId)).toEqual([settled.id]);
      expect(ok?.skippedRepos).toEqual([]);
      const skipped = preview.groups.find((group) => group.repositoryId === missing.id);
      expect(skipped?.children).toEqual([]);
      expect(skipped?.skippedRepos[0]?.repositoryId).toBe(missing.id);
      expect(skipped?.skippedRepos[0]?.reason).toContain("missing or inaccessible");
    } finally {
      await fixture.cleanup();
    }
  });

  it("never lists a workspace a person created, only delegated worktrees", async () => {
    const fixture = await setupCleanup();
    try {
      await fixture.addWorkspace({ displayName: "manual-ws" });
      const preview = await previewCleanup({
        scope: "project",
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });
      expect(preview.groups[0]?.children).toEqual([]);
      expect(preview.totals.subagents.total).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("skips a repository whose canonical identity changed", async () => {
    const fixture = await setupCleanup();
    try {
      const stale = fixture.addRepository(fixture.repo, join(fixture.root, "bogus-common"));
      const preview = await previewCleanup({
        scope: "global",
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });
      const group = preview.groups.find((entry) => entry.repositoryId === stale.id);
      expect(group?.skippedRepos[0]?.reason).toContain("identity");
      const real = preview.groups.find((entry) => entry.repositoryId === fixture.repository.id);
      expect(real?.skippedRepos).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("counts a shared file once per repository", async () => {
    const fixture = await setupCleanup();
    try {
      const parent = await fixture.addWorkspace({ displayName: "parent-ws" });
      const first = await settledChild(fixture, parent, "first-child");
      const second = await settledChild(fixture, parent, "second-child");
      // Replace the checked-out copy with a hard link, so both worktrees share one inode.
      await unlink(join(second.path, "data.bin"));
      await link(join(first.path, "data.bin"), join(second.path, "data.bin"));
      const status = await git(second.path, ["status", "--porcelain"]);
      expect(status.trim()).toBe("");

      const preview = await previewCleanup({
        scope: "project",
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });
      const plans = preview.groups[0]?.children ?? [];
      expect(plans.map((plan) => plan.removable)).toEqual([true, true]);
      expect(preview.totals.subagents.reclaimableBytes).toBe(100_000);
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not count a shared node_modules", async () => {
    const fixture = await setupCleanup([
      { path: "data.bin", size: 100_000 },
      { path: ".gitignore", content: "node_modules\n" },
    ]);
    try {
      const parent = await fixture.addWorkspace({ displayName: "parent-ws" });
      const workspace = await settledChild(fixture, parent, "linked-deps");
      const shared = join(fixture.root, "shared-node-modules");
      await mkdir(join(shared, "package"), { recursive: true });
      await writeFile(join(shared, "package", "index.js"), "y".repeat(50_000));
      await symlink(shared, join(workspace.path, "node_modules"));

      const preview = await previewCleanup({
        scope: "project",
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });
      const plan = preview.groups[0]?.children[0];
      expect(plan?.reasons).toEqual([]);
      expect(plan?.removable).toBe(true);
      expect(plan?.reclaimableBytes).not.toBeNull();
      expect(plan?.reclaimableBytes ?? 0).toBeLessThan(150_000);
      expect(plan?.reclaimableBytes ?? 0).toBeGreaterThanOrEqual(100_000);
    } finally {
      await fixture.cleanup();
    }
  });
});
