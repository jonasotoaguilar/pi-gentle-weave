import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { archivedSessions } from "../../../lib/cleanup/index.ts";
import { removeWorkspace } from "../../../lib/lifecycle/index.ts";
import { setupCleanup } from "./helpers.ts";

describe("archivedSessions", () => {
  it("keeps archived conversations discoverable with their workspace identity", async () => {
    const fixture = await setupCleanup();
    try {
      const workspace = await fixture.addWorkspace({
        displayName: "history-ws",
        lifecycle: "archived",
      });
      const session = fixture.addSession(workspace.id, {
        meaningful: true,
        name: "archived conversation",
      });
      const archived = await archivedSessions(fixture.repo, fixture.registry);
      expect(archived).toHaveLength(1);
      expect(archived[0]).toMatchObject({
        sessionId: session.id,
        name: "archived conversation",
        meaningful: true,
        workspaceId: workspace.id,
        workspaceName: "history-ws",
        lifecycle: "archived",
        path: workspace.path,
        branch: workspace.branch,
        cwdAliases: [workspace.path],
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps a closed workspace's conversations discoverable with their ODD workspace identity", async () => {
    const fixture = await setupCleanup();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "closed-ws" });
      const session = fixture.addSession(workspace.id, {
        meaningful: true,
        name: "closed conversation",
      });
      await removeWorkspace({
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
        workspaceId: workspace.id,
      });

      const archived = await archivedSessions(fixture.repo, fixture.registry);
      expect(archived).toHaveLength(1);
      expect(archived[0]).toMatchObject({
        sessionId: session.id,
        workspaceId: workspace.id,
        workspaceName: "closed-ws",
        path: workspace.path,
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("lists nothing for a repository without archived conversations", async () => {
    const fixture = await setupCleanup();
    try {
      await fixture.addWorkspace({ displayName: "live-ws" });
      expect(await archivedSessions(fixture.repo, fixture.registry)).toEqual([]);
      expect(await archivedSessions(join(fixture.root, "unknown"), fixture.registry)).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });
});
