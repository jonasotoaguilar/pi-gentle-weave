import { link, mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { measureWorkspaceBytes, previewCleanup } from "../../../src/core/cleanup/index.ts";
import { acquireLease, processStartMarker } from "../../../src/core/registry/index.ts";
import { git } from "../git/helpers.ts";
import { dirtyWorkspace, setupCleanup } from "./helpers.ts";

describe("previewCleanup: project scope", () => {
  it("previews an empty provisional workspace for retirement", async () => {
    const fixture = await setupCleanup();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "empty-ws" });
      const preview = await previewCleanup({
        scope: "project",
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      const group = preview.groups[0];
      expect(group?.repositoryId).toBe(fixture.repository.id);
      expect(group?.repoPath).toBe(fixture.repo);
      expect(group?.skippedRepos).toEqual([]);
      const plan = group?.workspaces[0];
      expect(plan?.id).toBe(workspace.id);
      expect(plan?.eligible).toBe(true);
      expect(plan?.reasons).toEqual([]);
      expect(plan?.action).toBe("retire");
      expect(plan?.sessions).toBe(0);
      expect(plan?.reclaimableBytes).toBe(100_000);
      expect(preview.totals).toMatchObject({
        repositories: 1,
        workspaces: 1,
        eligible: 1,
        protected: 0,
        sessions: 0,
        retirable: 1,
        archivable: 0,
        reclaimableBytes: 100_000,
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("archives a clean eligible workspace that has a meaningful conversation", async () => {
    const fixture = await setupCleanup();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "used-ws" });
      fixture.addSession(workspace.id, { meaningful: true, name: "kept conversation" });
      const preview = await previewCleanup({
        scope: "project",
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      const plan = preview.groups[0]?.workspaces[0];
      expect(plan?.eligible).toBe(true);
      expect(plan?.action).toBe("archive");
      expect(plan?.sessions).toBe(1);
      expect(plan?.meaningfulSessions).toBe(1);
      expect(plan?.reclaimableBytes).toBeNull();
      expect(preview.totals.archivable).toBe(1);
      expect(preview.totals.sessions).toBe(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it("protects manual, external, identified and primary workspaces", async () => {
    const fixture = await setupCleanup();
    try {
      const manual = await fixture.addWorkspace({
        displayName: "manual-ws",
        provenance: "manual",
        namingSource: "manual",
      });
      const external = await fixture.addWorkspace({
        displayName: "external-ws",
        provenance: "external",
        namingSource: "manual",
      });
      const identified = await fixture.addWorkspace({ displayName: "identified-ws" });
      fixture.registry.workspaces.setOdd(identified.id, {
        primaryOdd: { path: "odd/tasks/feature.md", aliases: [] },
      });
      const primary = await fixture.addWorkspace({
        displayName: "primary-claim",
        path: fixture.repo,
        worktree: false,
      });

      const preview = await previewCleanup({
        scope: "project",
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });
      const byId = new Map(preview.groups[0]?.workspaces.map((plan) => [plan.id, plan]));
      expect(byId.get(manual.id)?.eligible).toBe(false);
      expect(byId.get(manual.id)?.reasons).toContain("provenance:manual");
      expect(byId.get(manual.id)?.action).toBe("none");
      expect(byId.get(external.id)?.reasons).toContain("provenance:external");
      expect(byId.get(identified.id)?.reasons).toContain("identity:identified");
      expect(byId.get(primary.id)?.reasons).toContain("primary-checkout");
      expect(preview.totals.protected).toBe(4);
      expect(preview.totals.eligible).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it("never offers worker and verify workspaces for bulk cleanup", async () => {
    const fixture = await setupCleanup();
    try {
      const parent = await fixture.addWorkspace({ displayName: "parent-ws" });
      await fixture.addWorkspace({
        displayName: "child-ws",
        kind: "worker",
        provenance: "delegated",
        parentWorkspaceId: parent.id,
      });
      const preview = await previewCleanup({
        scope: "project",
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });
      const ids = preview.groups[0]?.workspaces.map((plan) => plan.id) ?? [];
      expect(ids).toHaveLength(1);
      expect(ids[0]).toBe(parent.id);
    } finally {
      await fixture.cleanup();
    }
  });

  it("protects workspaces with uncommitted work or unique commits", async () => {
    const fixture = await setupCleanup();
    try {
      const dirty = await fixture.addWorkspace({ displayName: "dirty-ws" });
      await dirtyWorkspace(dirty.path);
      const ahead = await fixture.addWorkspace({ displayName: "ahead-ws" });
      await git(ahead.path, ["commit", "-q", "--allow-empty", "-m", "local only"]);

      const preview = await previewCleanup({
        scope: "project",
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });
      const byId = new Map(preview.groups[0]?.workspaces.map((plan) => [plan.id, plan]));
      expect(byId.get(dirty.id)?.reasons).toContain("uncommitted-work");
      expect(byId.get(ahead.id)?.reasons).toContain("unique-commits");
    } finally {
      await fixture.cleanup();
    }
  });

  it("excludes the current bound workspace, active leases and pending moves", async () => {
    const fixture = await setupCleanup();
    try {
      const current = await fixture.addWorkspace({ displayName: "current-ws" });
      const leased = await fixture.addWorkspace({ displayName: "leased-ws" });
      const moving = await fixture.addWorkspace({ displayName: "moving-ws" });
      acquireLease(
        leased.id,
        {
          sessionId: "live-session",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath: fixture.registry.dbPath },
      );
      fixture.registry.workspaces.setPendingMove(moving.id, {
        toPath: join(fixture.root, "moved-away"),
        toBranch: null,
      });

      const preview = await previewCleanup({
        scope: "project",
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        currentWorkspaceId: current.id,
        lockDir: fixture.stateDir,
      });
      const byId = new Map(preview.groups[0]?.workspaces.map((plan) => [plan.id, plan]));
      expect(byId.get(current.id)?.reasons).toContain("current-workspace");
      expect(byId.get(leased.id)?.reasons).toContain("active-lease");
      expect(byId.get(moving.id)?.reasons).toContain("pending-move");
    } finally {
      await fixture.cleanup();
    }
  });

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
      expect(preview.groups[0]?.workspaces).toEqual([]);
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
      const workspace = await fixture.addWorkspace({ displayName: "good-ws" });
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
      expect(ok?.workspaces.map((plan) => plan.id)).toEqual([workspace.id]);
      expect(ok?.skippedRepos).toEqual([]);
      const skipped = preview.groups.find((group) => group.repositoryId === missing.id);
      expect(skipped?.workspaces).toEqual([]);
      expect(skipped?.skippedRepos[0]?.repositoryId).toBe(missing.id);
      expect(skipped?.skippedRepos[0]?.reason).toContain("missing or inaccessible");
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
      const first = await fixture.addWorkspace({ displayName: "first-ws" });
      const second = await fixture.addWorkspace({ displayName: "second-ws" });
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
      const plans = preview.groups[0]?.workspaces ?? [];
      expect(plans.every((plan) => plan.eligible)).toBe(true);
      expect(preview.totals.reclaimableBytes).toBe(100_000);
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
      const workspace = await fixture.addWorkspace({ displayName: "linked-deps" });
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
      const plan = preview.groups[0]?.workspaces[0];
      expect(plan?.reasons).toEqual([]);
      expect(plan?.eligible).toBe(true);
      expect(plan?.action).toBe("retire");
      expect(plan?.reclaimableBytes).not.toBeNull();
      expect(plan?.reclaimableBytes ?? 0).toBeLessThan(150_000);
      expect(plan?.reclaimableBytes ?? 0).toBeGreaterThanOrEqual(100_000);
    } finally {
      await fixture.cleanup();
    }
  });
});
