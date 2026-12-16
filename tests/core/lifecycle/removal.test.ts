import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  archiveWorkspace,
  createChildWorkspace,
  createRootWorkspace,
  removeWorkspace,
} from "../../../lib/lifecycle/index.ts";
import { acquireLease, processStartMarker, releaseLease } from "../../../lib/registry/index.ts";
import { commitAll, git, tryGit, writeFileAt } from "../git/helpers.ts";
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
    expect(h.registry.workspaces.get(workspace.id)?.closed).toBe(true);
    // The conversation and its association survive under the closed workspace; it never falls
    // back to the primary checkout.
    expect(h.registry.associations.listForWorkspace(workspace.id)).toHaveLength(1);
    expect(h.registry.associations.currentWorkspaceForSession(session.id)).toBe(workspace.id);
    expect(h.registry.sessions.get(session.id)?.name).toBe("Kept conversation");
    expect(await tryGit(h.repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).not.toBeNull();
    expect(h.registry.journal.list({ operation: "workspace_tombstone" })).toHaveLength(1);
    expect(h.registry.journal.list({ operation: "workspace_remove" }).at(-1)?.state).toBe(
      "completed",
    );
  });

  it("preserves every session association when worktrees are removed", async () => {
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

    expect(h.registry.associations.listForWorkspace(first.id)).toHaveLength(1);
    expect(h.registry.associations.listForWorkspace(second.id)).toHaveLength(1);
    expect(h.registry.associations.currentWorkspaceForSession("session-multi")).toBe(second.id);

    await removeWorkspace(h.context({ workspaceId: second.id }));

    // Closing both worktrees never moves the conversation to the primary checkout.
    expect(h.registry.associations.listForWorkspace(first.id)).toHaveLength(1);
    expect(h.registry.associations.listForWorkspace(second.id)).toHaveLength(1);
    expect(h.registry.associations.currentWorkspaceForSession("session-multi")).toBe(second.id);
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
    expect(h.registry.workspaces.get(workspace.id)?.closed).toBe(true);
  });

  it("refuses a moved/replaced root before cascading child removals", async () => {
    const workspace = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: workspace.id,
    });
    const child = await createChildWorkspace(
      h.context({ parentWorkspaceId: workspace.id, role: "worker", delegationId: delegation.id }),
    );
    if (child === null) throw new Error("child was not created");
    await writeFileAt(child.path, "dirty.txt", "child work\n");

    await git(h.repo, ["worktree", "move", workspace.path, `${workspace.path}-moved`]);
    await mkdir(workspace.path, { recursive: true });

    const codes = await blockerCodes(
      removeWorkspace(
        h.context({
          workspaceId: workspace.id,
          force: true,
          discardDirty: true,
          acknowledgeUniqueCommits: true,
        }),
      ),
    );

    expect(codes).toContain("unknown-worktree");
    expect(existsSync(join(child.path, "dirty.txt"))).toBe(true);
    expect(h.registry.workspaces.get(child.id)?.lifecycle).not.toBe("archived");
    expect(h.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("refuses to force-close when the old path was replaced by a different linked worktree", async () => {
    const workspace = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: workspace.id,
    });
    const child = await createChildWorkspace(
      h.context({ parentWorkspaceId: workspace.id, role: "worker", delegationId: delegation.id }),
    );
    if (child === null) throw new Error("child was not created");
    await writeFileAt(child.path, "dirty.txt", "child work\n");

    await git(h.repo, ["worktree", "move", workspace.path, `${workspace.path}-moved`]);
    await git(h.repo, ["worktree", "add", "-q", "-b", "replacement", workspace.path]);
    await writeFileAt(workspace.path, "replacement.txt", "replacement\n");

    const codes = await blockerCodes(
      removeWorkspace(
        h.context({
          workspaceId: workspace.id,
          force: true,
          discardDirty: true,
          acknowledgeUniqueCommits: true,
        }),
      ),
    );

    expect(codes).toContain("unknown-worktree");
    expect(existsSync(join(workspace.path, "replacement.txt"))).toBe(true);
    expect(existsSync(join(child.path, "dirty.txt"))).toBe(true);
    expect(h.registry.workspaces.get(child.id)?.lifecycle).not.toBe("archived");
    expect(h.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("force-closes a dirty workspace with active children and pending integrations", async () => {
    const workspace = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: workspace.id,
    });
    const child = await createChildWorkspace(
      h.context({ parentWorkspaceId: workspace.id, role: "worker", delegationId: delegation.id }),
    );
    if (child === null) throw new Error("child was not created");
    h.registry.integrations.create({ workspaceId: child.id, status: "pending" });
    await commitAll(workspace.path, "unique work");
    await writeFileAt(workspace.path, "draft.txt", "uncommitted\n");
    const branch = String(workspace.branch);

    const result = await removeWorkspace(
      h.context({
        workspaceId: workspace.id,
        force: true,
        discardDirty: true,
        acknowledgeUniqueCommits: true,
      }),
    );

    expect(result.removedPath).toBe(workspace.path);
    expect(result.removedChildren).toEqual([child.id]);
    expect(result.workspace.closed).toBe(true);
    expect(existsSync(workspace.path)).toBe(false);
    expect(existsSync(child.path)).toBe(false);
    expect(await tryGit(h.repo, ["rev-parse", "--verify", `refs/heads/${branch}`])).not.toBeNull();
  });
});
