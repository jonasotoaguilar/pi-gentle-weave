import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { restoreArchivedWorkspace, routeSession } from "../../../lib/session/index.ts";
import { git } from "../git/helpers.ts";
import { setupSession } from "./helpers.ts";

describe("routeSession", () => {
  it("starts a new workspace for a session without any association", async () => {
    const fixture = await setupSession();
    try {
      const route = await routeSession({
        sessionId: "session-1",
        sessionCwd: fixture.repo,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("new-workspace");
      expect(route.workspaceId).toBeUndefined();
      expect(route.requiresConfirmation).toBe(false);
      expect(route.reason).toContain("primary checkout");
    } finally {
      await fixture.cleanup();
    }
  });

  it("reuses the managed workspace a new session starts inside", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "reusable" });
      const route = await routeSession({
        sessionId: "session-2",
        sessionCwd: join(workspace.path),
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("new-workspace");
      expect(route.workspaceId).toBe(workspace.id);
      expect(route.requiresConfirmation).toBe(false);
      expect(route.reason).toContain("reusable");
    } finally {
      await fixture.cleanup();
    }
  });

  it("blocks routing when workspace isolation is disabled", async () => {
    const fixture = await setupSession();
    try {
      const route = await routeSession({
        sessionId: "session-disabled",
        sessionCwd: fixture.repo,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: { ...fixture.config, enabled: false },
      });
      expect(route.action).toBe("blocked");
      expect(route.requiresConfirmation).toBe(false);
      expect(route.reason).toContain("disabled");
    } finally {
      await fixture.cleanup();
    }
  });

  it("blocks a directory that holds the Git identity of another worktree", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "reused-dir" });
      fixture.registry.workspaces.markCreated(workspace.id, {
        gitAdminDir: join(fixture.root, "another-admin-dir"),
        branch: workspace.branch,
        lifecycle: "active",
      });
      fixture.associate("session-identity", workspace.id, workspace.path);
      const route = await routeSession({
        sessionId: "session-identity",
        sessionCwd: workspace.path,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("blocked");
      expect(route.requiresConfirmation).toBe(true);
      expect(route.reason).toContain("Git identity");
    } finally {
      await fixture.cleanup();
    }
  });

  it("binds a session whose associated workspace still exists", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "bound-ws" });
      fixture.associate("session-3", workspace.id, workspace.path);
      const route = await routeSession({
        sessionId: "session-3",
        // The session was opened in the primary checkout; the association still wins.
        sessionCwd: fixture.repo,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("bound");
      expect(route.workspaceId).toBe(workspace.id);
      expect(route.requiresConfirmation).toBe(false);
      expect(route.reason).toContain("bound-ws");
    } finally {
      await fixture.cleanup();
    }
  });

  it("rebinds to the discovered path when the workspace moved on disk", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "moved-ws" });
      const moved = join(fixture.root, "moved-ws");
      await git(fixture.repo, ["worktree", "move", workspace.path, moved]);
      fixture.associate("session-4", workspace.id, workspace.path);
      const route = await routeSession({
        sessionId: "session-4",
        sessionCwd: workspace.path,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("rebind");
      expect(route.workspaceId).toBe(workspace.id);
      expect(route.requiresConfirmation).toBe(true);
      expect(route.recovery?.kind).toBe("workspace");
      expect(route.recovery?.path).toBe(await realpath(moved));
      expect(route.reason).toContain("moved");
    } finally {
      await fixture.cleanup();
    }
  });

  it("rebinds a missing workspace from its recorded branch and revision", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({
        displayName: "lost-ws",
        worktree: false,
      });
      fixture.associate("session-5", workspace.id, workspace.path);
      const route = await routeSession({
        sessionId: "session-5",
        sessionCwd: workspace.path,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("rebind");
      expect(route.previousWorkspaceId).toBe(workspace.id);
      expect(route.workspaceId).toBeUndefined();
      expect(route.requiresConfirmation).toBe(true);
      expect(route.recovery).toMatchObject({
        kind: "recovered-workspace",
        workspaceId: null,
        branch: workspace.branch,
        revision: fixture.base,
      });
      expect(route.recovery?.path).toBe(workspace.path);
      expect(route.reason).toContain("missing");
    } finally {
      await fixture.cleanup();
    }
  });

  it("rebinds an archived workspace instead of opening it", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "archived-ws" });
      fixture.registry.workspaces.setRecoveryRevision(workspace.id, fixture.base);
      fixture.registry.workspaces.setLifecycle(workspace.id, "archived");
      fixture.associate("session-6", workspace.id, workspace.path);
      const route = await routeSession({
        sessionId: "session-6",
        sessionCwd: fixture.repo,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("rebind");
      expect(route.previousWorkspaceId).toBe(workspace.id);
      expect(route.requiresConfirmation).toBe(true);
      expect(route.recovery?.kind).toBe("recovered-workspace");
      expect(route.recovery?.revision).toBe(fixture.base);
      expect(route.reason).toContain("archived");
    } finally {
      await fixture.cleanup();
    }
  });

  it("blocks resuming a closed workspace until it is restored, then binds after restore", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "closed-ws" });
      fixture.associate("session-closed", workspace.id, workspace.path);
      const { removeWorkspace } = await import("../../../lib/lifecycle/index.ts");
      await removeWorkspace({
        workspaceId: workspace.id,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      const blocked = await routeSession({
        sessionId: "session-closed",
        sessionCwd: fixture.repo,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(blocked.action).toBe("blocked");
      expect(blocked.requiresConfirmation).toBe(true);
      expect(blocked.reason).toContain("closed");
      expect(blocked.reason).toContain("restore");
      expect(fixture.registry.associations.currentWorkspaceForSession("session-closed")).toBe(
        workspace.id,
      );

      const restored = await restoreArchivedWorkspace({
        workspaceId: workspace.id,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });
      expect(restored.restored).toBe(true);

      const bound = await routeSession({
        sessionId: "session-closed",
        sessionCwd: fixture.repo,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(bound.action).toBe("bound");
      expect(bound.workspaceId).toBe(workspace.id);
    } finally {
      await fixture.cleanup();
    }
  });

  it("blocks a missing workspace without a recoverable target", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({
        displayName: "unrecoverable",
        worktree: false,
        branch: null,
        baseRevision: null,
      });
      fixture.associate("session-7", workspace.id, workspace.path);
      const route = await routeSession({
        sessionId: "session-7",
        sessionCwd: workspace.path,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("blocked");
      expect(route.requiresConfirmation).toBe(true);
      expect(route.reason).toContain("no recoverable");
    } finally {
      await fixture.cleanup();
    }
  });

  it("blocks a recorded directory that is not a worktree of the repository", async () => {
    const fixture = await setupSession();
    try {
      const plain = join(fixture.root, "plain-directory");
      await mkdir(plain);
      const workspace = await fixture.addWorkspace({
        displayName: "ambiguous",
        path: plain,
        worktree: false,
      });
      fixture.associate("session-8", workspace.id, plain);
      const route = await routeSession({
        sessionId: "session-8",
        sessionCwd: plain,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("blocked");
      expect(route.requiresConfirmation).toBe(true);
      expect(route.reason).toContain("not a worktree");
    } finally {
      await fixture.cleanup();
    }
  });

  it("never routes a conversation into the primary checkout", async () => {
    const fixture = await setupSession();
    try {
      const workspace = await fixture.addWorkspace({
        displayName: "primary-claim",
        path: fixture.repo,
        worktree: false,
      });
      fixture.associate("session-9", workspace.id, fixture.repo);
      const route = await routeSession({
        sessionId: "session-9",
        sessionCwd: fixture.repo,
        repoPath: fixture.repo,
        registry: fixture.registry,
        config: fixture.config,
      });
      expect(route.action).toBe("blocked");
      expect(route.requiresConfirmation).toBe(true);
      expect(route.reason).toContain("primary checkout");
    } finally {
      await fixture.cleanup();
    }
  });
});
