import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitError, listWorktrees } from "../../../src/core/git/index.ts";
import { shortId } from "../../../src/core/ids.ts";
import {
  createRootWorkspace,
  relocateWorkspace,
  renameWorkspace,
  resumeWorkspace,
  suspendWorkspace,
  WorkspaceBlockedError,
} from "../../../src/core/lifecycle/index.ts";
import {
  acquireLease,
  getLease,
  processStartMarker,
  releaseLease,
} from "../../../src/core/registry/index.ts";
import { git } from "../git/helpers.ts";
import { blockerCodes, type LifecycleFixture, setupLifecycle, testConfig } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

describe("suspend and resume", () => {
  it("suspends a managed workspace and reactivates it without losing files", async () => {
    const workspace = await createRootWorkspace(h.context());

    const suspended = await suspendWorkspace(h.context({ workspaceId: workspace.id }));

    expect(suspended.lifecycle).toBe("suspended");
    expect(existsSync(workspace.path)).toBe(true);
    expect(h.registry.workspaces.get(workspace.id)?.branch).toBe(workspace.branch);

    const resumed = await resumeWorkspace(h.context({ workspaceId: workspace.id }));

    expect(resumed.lifecycle).toBe("active");
  });

  it("refuses to suspend while the workspace is leased", async () => {
    const workspace = await createRootWorkspace(h.context());
    const lease = acquireLease(
      workspace.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );

    const codes = await blockerCodes(suspendWorkspace(h.context({ workspaceId: workspace.id })));

    expect(codes).toContain("active-lease");
    expect(h.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
    releaseLease(workspace.id, lease.generation, { dbPath: h.registry.dbPath });
  });

  it("refuses to suspend while an integration is pending", async () => {
    const workspace = await createRootWorkspace(h.context());
    h.registry.integrations.create({ workspaceId: workspace.id, status: "pending" });

    const codes = await blockerCodes(suspendWorkspace(h.context({ workspaceId: workspace.id })));

    expect(codes).toContain("pending-integration");
    expect(getLease(workspace.id, { dbPath: h.registry.dbPath })).toBeNull();
  });
});

describe("renameWorkspace", () => {
  it("renames the display name immediately without touching path or branch", async () => {
    const workspace = await createRootWorkspace(h.context());

    const renamed = await renameWorkspace(
      h.context({ workspaceId: workspace.id, displayName: "Refero API" }),
    );

    expect(renamed.displayName).toBe("Refero API");
    expect(renamed.namingSource).toBe("manual");
    expect(renamed.path).toBe(workspace.path);
    expect(renamed.branch).toBe(workspace.branch);
    expect(renamed.pendingMove).toBeNull();
    expect(existsSync(workspace.path)).toBe(true);
    expect((await git(workspace.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      workspace.branch,
    );
  });
});

describe("relocateWorkspace", () => {
  it("moves the worktree, journals the relocation and keeps path aliases", async () => {
    const workspace = await createRootWorkspace(h.context({ provenance: "automatic" }));
    const target = join(h.root, "repo-worktrees", `moved-${shortId(workspace.id)}`);
    await mkdir(join(h.root, "repo-worktrees"), { recursive: true });

    const result = await relocateWorkspace(
      h.context({
        workspaceId: workspace.id,
        toPath: target,
        toBranch: "relocated-branch",
        config: testConfig({ relocation: { deferred: false } }),
      }),
    );

    expect(result.relocated).toBe(true);
    expect(result.workspace.path).toBe(await realpath(target));
    expect(result.workspace.previousPaths).toContain(workspace.path);
    expect(result.workspace.pendingMove).toBeNull();
    expect(result.workspace.branch).toBe("relocated-branch");
    expect(existsSync(workspace.path)).toBe(false);
    expect((await git(target, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      "relocated-branch",
    );
    const listing = await listWorktrees(h.repo);
    expect(listing.map((entry) => entry.path)).toContain(await realpath(target));
    expect(h.registry.journal.list({ operation: "workspace_relocate" }).at(-1)?.state).toBe(
      "completed",
    );
  });

  it("rolls back the journal and exposes pendingMove when git refuses the move", async () => {
    const workspace = await createRootWorkspace(h.context());
    const target = join(h.root, "repo-worktrees", `moved-${shortId(workspace.id)}`);
    await mkdir(join(h.root, "repo-worktrees"), { recursive: true });

    const result = await relocateWorkspace(
      h.context({
        workspaceId: workspace.id,
        toPath: target,
        config: testConfig({ relocation: { deferred: false } }),
        git: {
          moveWorktree: async () => {
            throw new GitError("git worktree move failed: simulated refusal", {
              args: ["worktree", "move"],
              code: 128,
              stdout: "",
              stderr: "simulated refusal",
              cwd: h.repo,
            });
          },
        },
      }),
    );

    expect(result.relocated).toBe(false);
    expect(result.reason).toContain("simulated refusal");
    expect(result.workspace.path).toBe(workspace.path);
    expect(result.workspace.pendingMove).toEqual({ toPath: target, toBranch: null });
    expect(h.registry.journal.list({ operation: "workspace_relocate" }).at(-1)?.state).toBe(
      "rolled_back",
    );
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("keeps the path and exposes pendingMove when the destination is occupied", async () => {
    const workspace = await createRootWorkspace(h.context());
    const target = join(h.root, "repo-worktrees", `occupied-${shortId(workspace.id)}`);
    await mkdir(target, { recursive: true });

    const result = await relocateWorkspace(
      h.context({ workspaceId: workspace.id, toPath: target }),
    );

    expect(result.relocated).toBe(false);
    expect(result.workspace.path).toBe(workspace.path);
    expect(result.workspace.pendingMove).toEqual({ toPath: target, toBranch: null });
    expect(result.reason).not.toBeNull();
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("never renames a published branch automatically", async () => {
    const workspace = await createRootWorkspace(h.context());
    const target = join(h.root, "repo-worktrees", `moved-${shortId(workspace.id)}`);
    await mkdir(join(h.root, "repo-worktrees"), { recursive: true });
    await git(h.repo, ["update-ref", `refs/remotes/origin/${String(workspace.branch)}`, "HEAD"]);

    const promise = relocateWorkspace(
      h.context({ workspaceId: workspace.id, toPath: target, toBranch: "renamed" }),
    );

    await expect(promise).rejects.toBeInstanceOf(WorkspaceBlockedError);
    expect(h.registry.workspaces.get(workspace.id)?.path).toBe(workspace.path);
    expect(h.registry.workspaces.get(workspace.id)?.branch).toBe(workspace.branch);
    expect(existsSync(workspace.path)).toBe(true);
  });
});
