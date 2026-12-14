import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  archiveWorkspace,
  createChildWorkspace,
  createRootWorkspace,
  removeWorkspace,
} from "../../../lib/lifecycle/index.ts";
import { acquireLease, processStartMarker, releaseLease } from "../../../lib/registry/index.ts";
import { commitAll, tryGit, writeFileAt } from "../git/helpers.ts";
import { blockerCodes, type LifecycleFixture, setupLifecycle } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

describe("archiveWorkspace", () => {
  it("retains the directory and records a tombstone with the recovery revision", async () => {
    const workspace = await createRootWorkspace(h.context());
    const session = h.registry.sessions.upsert({
      id: "session-archive",
      repositoryId: workspace.repositoryId,
      meaningful: true,
      name: "Keep me",
    });
    h.registry.associations.append({
      sessionId: session.id,
      workspaceId: workspace.id,
      cwd: workspace.path,
    });

    const archived = await archiveWorkspace(h.context({ workspaceId: workspace.id }));

    expect(archived.lifecycle).toBe("archived");
    expect(archived.recoveryRevision).not.toBeNull();
    expect(existsSync(workspace.path)).toBe(true);
    expect(h.registry.associations.listForWorkspace(workspace.id)).toHaveLength(1);
    const tombstones = h.registry.journal.list({ operation: "workspace_tombstone" });
    expect(tombstones).toHaveLength(1);
    const payload = tombstones[0]?.payload as { baseRevision: string | null };
    expect(payload.baseRevision).toBe(workspace.baseRevision);
  });

  it("refuses to archive while a writer lease is held", async () => {
    const workspace = await createRootWorkspace(h.context());
    const lease = acquireLease(
      workspace.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );

    const codes = await blockerCodes(archiveWorkspace(h.context({ workspaceId: workspace.id })));

    expect(codes).toContain("active-lease");
    expect(h.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
    releaseLease(workspace.id, lease.generation, { dbPath: h.registry.dbPath });
  });
});

describe("removeWorkspace", () => {
  it("persists a tombstone with associations before removing the worktree", async () => {
    const workspace = await createRootWorkspace(h.context());
    const session = h.registry.sessions.upsert({
      id: "session-keep",
      repositoryId: workspace.repositoryId,
      meaningful: true,
      name: "Kept conversation",
    });
    h.registry.associations.append({
      sessionId: session.id,
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    const branch = String(workspace.branch);

    const result = await removeWorkspace(h.context({ workspaceId: workspace.id }));

    expect(result.removedPath).toBe(workspace.path);
    expect(existsSync(workspace.path)).toBe(false);
    expect(result.branch).toBe(branch);
    expect(h.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
    // The conversation survives; its association to the removed worktree does not, so it falls
    // back to the project's primary checkout row.
    expect(h.registry.associations.listForWorkspace(workspace.id)).toHaveLength(0);
    expect(h.registry.associations.currentWorkspaceForSession(session.id)).toBeNull();
    expect(h.registry.sessions.get(session.id)?.name).toBe("Kept conversation");
    expect(await tryGit(h.repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).not.toBeNull();
    expect(h.registry.journal.list({ operation: "workspace_tombstone" })).toHaveLength(1);
    expect(h.registry.journal.list({ operation: "workspace_remove" }).at(-1)?.state).toBe(
      "completed",
    );
  });

  it("drops only the removed worktree's association and leaves the rest of the session's alone", async () => {
    const first = await createRootWorkspace(h.context());
    const second = await createRootWorkspace(h.context());
    h.registry.sessions.upsert({
      id: "session-multi",
      repositoryId: first.repositoryId,
      meaningful: true,
    });
    for (const workspace of [first, second]) {
      h.registry.associations.append({
        sessionId: "session-multi",
        workspaceId: workspace.id,
        cwd: workspace.path,
      });
    }

    await removeWorkspace(h.context({ workspaceId: first.id }));

    // The session still belongs to the other worktree: it is not sent back to the primary checkout.
    expect(h.registry.associations.listForWorkspace(first.id)).toHaveLength(0);
    expect(h.registry.associations.listForWorkspace(second.id)).toHaveLength(1);
    expect(h.registry.associations.currentWorkspaceForSession("session-multi")).toBe(second.id);

    await removeWorkspace(h.context({ workspaceId: second.id }));

    // With no worktree left, the conversation falls back to the project's primary checkout.
    expect(h.registry.associations.currentWorkspaceForSession("session-multi")).toBeNull();
    expect(h.registry.sessions.get("session-multi")).not.toBeNull();
  });

  it("blocks removal while a writer lease is held", async () => {
    const workspace = await createRootWorkspace(h.context());
    const lease = acquireLease(
      workspace.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );

    const codes = await blockerCodes(removeWorkspace(h.context({ workspaceId: workspace.id })));

    expect(codes).toContain("active-lease");
    expect(existsSync(workspace.path)).toBe(true);
    releaseLease(workspace.id, lease.generation, { dbPath: h.registry.dbPath });
  });

  it("blocks removal while an integration is pending", async () => {
    const workspace = await createRootWorkspace(h.context());
    h.registry.integrations.create({ workspaceId: workspace.id, status: "pending" });

    const codes = await blockerCodes(removeWorkspace(h.context({ workspaceId: workspace.id })));

    expect(codes).toContain("pending-integration");
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("blocks removal while active children exist", async () => {
    const workspace = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: workspace.id,
    });
    await createChildWorkspace(
      h.context({ parentWorkspaceId: workspace.id, role: "worker", delegationId: delegation.id }),
    );

    const codes = await blockerCodes(removeWorkspace(h.context({ workspaceId: workspace.id })));

    expect(codes).toContain("active-children");
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("blocks dirty removal until the dirty state is explicitly discarded", async () => {
    const workspace = await createRootWorkspace(h.context());
    await writeFileAt(workspace.path, "notes.txt", "draft");

    const codes = await blockerCodes(removeWorkspace(h.context({ workspaceId: workspace.id })));

    expect(codes).toContain("uncommitted-work");
    expect(existsSync(workspace.path)).toBe(true);

    const result = await removeWorkspace(
      h.context({ workspaceId: workspace.id, discardDirty: true }),
    );

    expect(result.discarded?.untracked).toBe(true);
    expect(result.discarded?.paths).toContain("notes.txt");
    expect(existsSync(workspace.path)).toBe(false);
  });

  it("blocks removal while ignored local artifacts would be destroyed", async () => {
    await writeFileAt(h.repo, ".gitignore", "locals/\n");
    await commitAll(h.repo, "ignore locals");
    const workspace = await createRootWorkspace(h.context());
    await writeFileAt(workspace.path, "locals/notes.txt", "local notes");

    const codes = await blockerCodes(removeWorkspace(h.context({ workspaceId: workspace.id })));

    expect(codes).toContain("local-artifacts");
    expect(existsSync(workspace.path)).toBe(true);

    const result = await removeWorkspace(
      h.context({ workspaceId: workspace.id, discardDirty: true }),
    );

    expect(result.discarded?.notBackedUp).toContain("locals/notes.txt");
    expect(existsSync(workspace.path)).toBe(false);
  });

  it("blocks removal while the workspace holds unique commits", async () => {
    const workspace = await createRootWorkspace(h.context());
    await commitAll(workspace.path, "unique work");
    const branch = String(workspace.branch);

    const codes = await blockerCodes(removeWorkspace(h.context({ workspaceId: workspace.id })));

    expect(codes).toContain("unique-commits");
    expect(existsSync(workspace.path)).toBe(true);

    const result = await removeWorkspace(
      h.context({ workspaceId: workspace.id, acknowledgeUniqueCommits: true }),
    );

    expect(result.discarded?.uniqueCommits).toBe(1);
    expect(existsSync(workspace.path)).toBe(false);
    expect(await tryGit(h.repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).not.toBeNull();
  });

  it("is idempotent when the removal is retried", async () => {
    const workspace = await createRootWorkspace(h.context());

    const first = await removeWorkspace(h.context({ workspaceId: workspace.id }));
    const second = await removeWorkspace(h.context({ workspaceId: workspace.id }));

    expect(first.removedPath).toBe(workspace.path);
    expect(second.removedPath).toBeNull();
    expect(h.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
  });
});
