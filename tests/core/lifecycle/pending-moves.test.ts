import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listWorktrees } from "../../../src/core/git/index.ts";
import { shortId } from "../../../src/core/ids.ts";
import {
  applyPendingMoves,
  createRootWorkspace,
  reconcileOnStartup,
  relocateWorkspace,
} from "../../../src/core/lifecycle/index.ts";
import {
  acquireLease,
  processStartMarker,
  releaseLease,
} from "../../../src/core/registry/index.ts";
import type { WorkspaceRecord } from "../../../src/core/types.ts";
import { type LifecycleFixture, setupLifecycle, testConfig } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

async function targetPath(workspace: WorkspaceRecord): Promise<string> {
  const parent = join(h.root, "repo-worktrees");
  await mkdir(parent, { recursive: true });
  return join(parent, `moved-${shortId(workspace.id)}`);
}

describe("relocation.deferred", () => {
  it("records the pending move and keeps the physical path when it is enabled", async () => {
    const workspace = await createRootWorkspace(h.context());
    const target = await targetPath(workspace);

    const result = await relocateWorkspace(
      h.context({ workspaceId: workspace.id, toPath: target, toBranch: "identified-branch" }),
    );

    expect(result.relocated).toBe(false);
    expect(result.workspace.path).toBe(workspace.path);
    expect(result.workspace.pendingMove).toEqual({ toPath: target, toBranch: "identified-branch" });
    expect(result.reason).toContain("relocation.deferred");
    expect(existsSync(workspace.path)).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(h.registry.journal.list({ operation: "workspace_relocate" }).at(-1)?.state).toBe(
      "completed",
    );
  });

  it("moves immediately when it is disabled", async () => {
    const workspace = await createRootWorkspace(h.context());
    const target = await targetPath(workspace);
    const immediate = h.context({
      workspaceId: workspace.id,
      toPath: target,
      toBranch: "identified-branch",
      config: testConfig({ relocation: { deferred: false } }),
    });

    const result = await relocateWorkspace(immediate);

    expect(result.relocated).toBe(true);
    expect(result.workspace.path).toBe(await realpath(target));
    expect(result.workspace.pendingMove).toBeNull();
    expect(result.workspace.branch).toBe("identified-branch");
    expect(existsSync(workspace.path)).toBe(false);
  });
});

describe("applyPendingMoves", () => {
  it("applies a recorded move at the safe boundary", async () => {
    const workspace = await createRootWorkspace(h.context({ provenance: "automatic" }));
    const target = await targetPath(workspace);
    await relocateWorkspace(h.context({ workspaceId: workspace.id, toPath: target }));

    const result = await applyPendingMoves(h.context());

    expect(result.applied.map((entry) => entry.workspaceId)).toEqual([workspace.id]);
    expect(result.refused).toEqual([]);
    const moved = h.registry.workspaces.get(workspace.id);
    expect(moved?.path).toBe(await realpath(target));
    expect(moved?.previousPaths).toContain(workspace.path);
    expect(moved?.pendingMove).toBeNull();
    expect(existsSync(workspace.path)).toBe(false);
    expect((await listWorktrees(h.repo)).map((entry) => entry.path)).toContain(
      await realpath(target),
    );
  });

  it("is idempotent across two runs", async () => {
    const workspace = await createRootWorkspace(h.context({ provenance: "automatic" }));
    const target = await targetPath(workspace);
    await relocateWorkspace(h.context({ workspaceId: workspace.id, toPath: target }));

    const first = await applyPendingMoves(h.context());
    const journalAfterFirst = h.registry.journal.list({ operation: "workspace_relocate" }).length;
    const second = await applyPendingMoves(h.context());

    expect(first.applied).toHaveLength(1);
    expect(second.applied).toEqual([]);
    expect(second.refused).toEqual([]);
    expect(h.registry.journal.list({ operation: "workspace_relocate" }).length).toBe(
      journalAfterFirst,
    );
    expect(h.registry.workspaces.get(workspace.id)?.path).toBe(await realpath(target));
  });

  it("refuses while a live lease owns the workspace and keeps the pending move", async () => {
    const workspace = await createRootWorkspace(h.context({ provenance: "automatic" }));
    const target = await targetPath(workspace);
    await relocateWorkspace(h.context({ workspaceId: workspace.id, toPath: target }));
    const lease = acquireLease(
      workspace.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );

    const blocked = await applyPendingMoves(h.context());

    expect(blocked.applied).toEqual([]);
    expect(blocked.refused.map((entry) => entry.workspaceId)).toEqual([workspace.id]);
    expect(blocked.refused[0]?.blockers).toContain("active-lease");
    const kept = h.registry.workspaces.get(workspace.id);
    expect(kept?.path).toBe(workspace.path);
    expect(kept?.pendingMove).toEqual({ toPath: target, toBranch: null });
    expect(existsSync(workspace.path)).toBe(true);

    releaseLease(workspace.id, lease.generation, { dbPath: h.registry.dbPath });
    const applied = await applyPendingMoves(h.context());

    expect(applied.applied.map((entry) => entry.workspaceId)).toEqual([workspace.id]);
    expect(h.registry.workspaces.get(workspace.id)?.path).toBe(await realpath(target));
  });

  it("refuses while an integration is pending and keeps the pending move", async () => {
    const workspace = await createRootWorkspace(h.context({ provenance: "automatic" }));
    const target = await targetPath(workspace);
    await relocateWorkspace(h.context({ workspaceId: workspace.id, toPath: target }));
    h.registry.integrations.create({ workspaceId: workspace.id, status: "pending" });

    const result = await applyPendingMoves(h.context());

    expect(result.applied).toEqual([]);
    expect(result.refused[0]?.blockers).toContain("pending-integration");
    expect(h.registry.workspaces.get(workspace.id)?.pendingMove).toEqual({
      toPath: target,
      toBranch: null,
    });
  });

  it("refuses while the destination is occupied and keeps the pending move", async () => {
    const workspace = await createRootWorkspace(h.context({ provenance: "automatic" }));
    const target = await targetPath(workspace);
    await relocateWorkspace(h.context({ workspaceId: workspace.id, toPath: target }));
    await mkdir(target, { recursive: true });

    const result = await applyPendingMoves(h.context());

    expect(result.applied).toEqual([]);
    expect(result.refused[0]?.reason).toContain("destination already exists");
    expect(h.registry.workspaces.get(workspace.id)?.path).toBe(workspace.path);
    expect(h.registry.workspaces.get(workspace.id)?.pendingMove).toEqual({
      toPath: target,
      toBranch: null,
    });
  });

  it("applies recorded moves during startup reconciliation", async () => {
    const workspace = await createRootWorkspace(h.context({ provenance: "automatic" }));
    const target = await targetPath(workspace);
    await relocateWorkspace(h.context({ workspaceId: workspace.id, toPath: target }));

    const result = await reconcileOnStartup(h.context());

    expect(result.relocations.map((entry) => entry.workspaceId)).toEqual([workspace.id]);
    expect(result.external).toEqual([]);
    expect(h.registry.workspaces.get(workspace.id)?.path).toBe(await realpath(target));
  });
});
