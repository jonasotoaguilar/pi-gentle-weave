import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureChangeset } from "../../../lib/git/index.ts";
import {
  createChildWorkspace,
  createRootWorkspace,
  LifecycleError,
  removeChildWorkspace,
} from "../../../lib/lifecycle/index.ts";
import { acquireLease, processStartMarker, releaseLease } from "../../../lib/registry/index.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { commitAll, git, tryGit, writeFileAt } from "../git/helpers.ts";
import { blockerCodes, type LifecycleFixture, setupLifecycle } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

function must<T>(value: T | null): T {
  if (value === null) throw new Error("expected a value");
  return value;
}

function snapshotRef(workspaceId: string): string {
  return `refs/pi-workspaces/snapshots/${workspaceId}`;
}

async function refExists(ref: string): Promise<boolean> {
  return (await tryGit(h.repo, ["rev-parse", "--verify", "--quiet", ref])) !== null;
}

interface ChildFixture {
  parent: WorkspaceRecord;
  child: WorkspaceRecord;
}

/** A real child worktree born from a parent worktree, exactly as delegation creates it. */
async function childOf(
  role: "worker" | "verify" = "worker",
  executionStatus: "succeeded" | "running" = "succeeded",
): Promise<ChildFixture> {
  const parent = await createRootWorkspace(h.context());
  const delegation = h.registry.delegations.create({
    role,
    parentWorkspaceId: parent.id,
    executionStatus,
  });
  const child = must(
    await createChildWorkspace(
      h.context({ parentWorkspaceId: parent.id, role, delegationId: delegation.id }),
    ),
  );
  return { parent, child };
}

/** Tree hash of the child's current content, computed through the public capture path. */
async function currentTree(child: WorkspaceRecord): Promise<string> {
  const baseTree = (
    await git(child.path, ["rev-parse", `${String(child.baseRevision)}^{tree}`])
  ).trim();
  const captured = await captureChangeset(child.path, baseTree);
  return captured.resultTreeHash;
}

describe("removeChildWorkspace", () => {
  it("removes a dirty child whose tree equals the retained changeset and deletes its ref", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules/\n");
    await writeFileAt(h.repo, "a.txt", "a\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf();
    await writeFileAt(child.path, "notes.txt", "draft\n");
    // A provisioned child always carries ignored local artifacts (dependencies and allowlisted
    // configuration files); they are not part of the changeset and go away with the directory.
    await writeFileAt(child.path, "node_modules/pkg/index.js", "module.exports = 1;\n");
    const expectedTreeHash = await currentTree(child);
    expect(await refExists(snapshotRef(child.id))).toBe(true);

    const result = await removeChildWorkspace(
      h.context({ workspaceId: child.id, expectedTreeHash, reason: "integration merged" }),
    );

    expect(result.removedPath).toBe(child.path);
    expect(existsSync(child.path)).toBe(false);
    expect(result.discarded?.untracked).toBe(true);
    expect(result.discarded?.paths).toContain("notes.txt");
    expect(result.discarded?.notBackedUp).toContain("node_modules/pkg/index.js");
    expect(result.snapshotRef).toEqual({ name: snapshotRef(child.id), deleted: true });
    expect(await refExists(snapshotRef(child.id))).toBe(false);
    expect(h.registry.workspaces.get(child.id)?.lifecycle).toBe("archived");
    // The parent it was born from is untouched.
    expect(existsSync(parent.path)).toBe(true);
    expect((await git(parent.path, ["status", "--porcelain"])).trim()).toBe("");

    const journal = h.registry.journal.list({ operation: "workspace_child_remove" }).at(-1);
    expect(journal?.state).toBe("completed");
    const tombstone = h.registry.journal.list({ operation: "workspace_tombstone" }).at(-1);
    expect(tombstone?.payload).toMatchObject({ workspaceId: child.id, path: child.path });
    expect(await git(h.repo, ["worktree", "list", "--porcelain"])).not.toContain(child.path);
  });

  it("fails closed when the child holds edits newer than the retained changeset", async () => {
    const { child } = await childOf();
    await writeFileAt(child.path, "notes.txt", "draft\n");
    const expectedTreeHash = await currentTree(child);
    await writeFileAt(child.path, "notes.txt", "newer draft\n");

    const codes = await blockerCodes(
      removeChildWorkspace(h.context({ workspaceId: child.id, expectedTreeHash })),
    );

    expect(codes).toContain("child-changed");
    expect(existsSync(child.path)).toBe(true);
    expect(await refExists(snapshotRef(child.id))).toBe(true);
    expect(h.registry.workspaces.get(child.id)?.lifecycle).not.toBe("archived");
  });

  it("blocks removal while a live lease owns the child", async () => {
    const { child } = await childOf();
    const expectedTreeHash = await currentTree(child);
    const lease = acquireLease(
      child.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );
    try {
      const codes = await blockerCodes(
        removeChildWorkspace(h.context({ workspaceId: child.id, expectedTreeHash })),
      );

      expect(codes).toContain("active-lease");
      expect(existsSync(child.path)).toBe(true);
      expect(await refExists(snapshotRef(child.id))).toBe(true);
    } finally {
      releaseLease(child.id, lease.generation, { dbPath: h.registry.dbPath });
    }
  });

  it("blocks removal while an active delegation owns the child", async () => {
    const { child } = await childOf("worker", "running");
    const expectedTreeHash = await currentTree(child);

    const codes = await blockerCodes(
      removeChildWorkspace(h.context({ workspaceId: child.id, expectedTreeHash })),
    );

    expect(codes).toContain("active-delegation");
    expect(existsSync(child.path)).toBe(true);
    expect(await refExists(snapshotRef(child.id))).toBe(true);
  });

  it("never removes a root workspace", async () => {
    const root = await createRootWorkspace(h.context());

    await expect(removeChildWorkspace(h.context({ workspaceId: root.id }))).rejects.toThrow(
      LifecycleError,
    );
    await expect(removeChildWorkspace(h.context({ workspaceId: root.id }))).rejects.toThrow(
      /only worker or verify/,
    );
    expect(existsSync(root.path)).toBe(true);
  });

  it("is idempotent when the child is already gone", async () => {
    const { child } = await childOf();
    const first = await removeChildWorkspace(
      h.context({ workspaceId: child.id, expectedTreeHash: await currentTree(child) }),
    );
    const second = await removeChildWorkspace(h.context({ workspaceId: child.id }));

    expect(first.removedPath).toBe(child.path);
    expect(second.removedPath).toBeNull();
    expect(second.snapshotRef.deleted).toBe(true);
    expect(h.registry.workspaces.get(child.id)?.lifecycle).toBe("archived");
  });

  it("preserves session associations of a removed child", async () => {
    const { child } = await childOf();
    const session = h.registry.sessions.upsert({
      id: "session-child",
      repositoryId: child.repositoryId,
      name: "child conversation",
    });
    h.registry.associations.append({
      sessionId: session.id,
      workspaceId: child.id,
      cwd: child.path,
    });

    await removeChildWorkspace(
      h.context({ workspaceId: child.id, expectedTreeHash: await currentTree(child) }),
    );

    expect(h.registry.associations.listForWorkspace(child.id)).toHaveLength(1);
    expect(h.registry.associations.currentWorkspaceForSession(session.id)).toBe(child.id);
  });

  it("force-removes a changed child even while its delegation and lease are live", async () => {
    const { parent, child } = await childOf("worker", "running");
    await writeFileAt(child.path, "notes.txt", "draft\n");
    const lease = acquireLease(
      child.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );
    try {
      const result = await removeChildWorkspace(
        h.context({
          workspaceId: child.id,
          force: true,
          discardDirty: true,
          acknowledgeUniqueCommits: true,
        }),
      );
      expect(result.removedPath).toBe(child.path);
      expect(existsSync(child.path)).toBe(false);
      expect(existsSync(parent.path)).toBe(true);
      expect(h.registry.workspaces.get(child.id)?.lifecycle).toBe("archived");
      expect(h.registry.workspaces.get(child.id)?.closed).toBe(true);
    } finally {
      releaseLease(child.id, lease.generation, { dbPath: h.registry.dbPath });
    }
  });
});
