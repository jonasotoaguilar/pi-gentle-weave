import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRootWorkspace, removeWorkspace } from "../../../lib/lifecycle/index.ts";
import { restoreArchivedWorkspace } from "../../../lib/session/index.ts";
import { type LifecycleFixture, setupLifecycle } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

describe("restore of a closed workspace", () => {
  it("recreates the worktree, clears close and keeps the session association", async () => {
    const workspace = await createRootWorkspace(h.context());
    const session = h.registry.sessions.upsert({
      id: "session-closed",
      repositoryId: workspace.repositoryId,
      name: "closed conversation",
    });
    h.registry.associations.append({
      sessionId: session.id,
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    await removeWorkspace(h.context({ workspaceId: workspace.id }));

    const closed = h.registry.workspaces.get(workspace.id);
    expect(closed?.closed).toBe(true);
    expect(existsSync(workspace.path)).toBe(false);

    const result = await restoreArchivedWorkspace({
      workspaceId: workspace.id,
      repoPath: h.repo,
      registry: h.registry,
      config: h.config,
      lockDir: h.stateDir,
    });

    expect(result.restored).toBe(true);
    if (!result.restored) throw new Error("the restore was refused");
    expect(result.workspace.closed).toBe(false);
    expect(result.workspace.lifecycle).toBe("active");
    expect(existsSync(workspace.path)).toBe(true);
    expect(h.registry.associations.listForWorkspace(workspace.id)).toHaveLength(1);
    expect(h.registry.associations.currentWorkspaceForSession(session.id)).toBe(workspace.id);
  });
});
