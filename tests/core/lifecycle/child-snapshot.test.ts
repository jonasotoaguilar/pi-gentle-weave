import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UnsupportedContentError } from "../../../src/core/git/index.ts";
import { createChildWorkspace, createRootWorkspace } from "../../../src/core/lifecycle/index.ts";
import type { WorkspaceRecord } from "../../../src/core/types.ts";
import { commitAll, git, readText, tryGit, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle, testConfig, worktreeFacts } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

/** Tracked fixture with an ignore rule for local artifacts, committed before any workspace. */
async function seedTrackedFiles(): Promise<void> {
  await writeFileAt(h.repo, ".gitignore", "*.log\n.env\n");
  await writeFileAt(h.repo, "modified.txt", "original\n");
  await writeFileAt(h.repo, "staged.txt", "original\n");
  await writeFileAt(h.repo, "unstaged.txt", "original\n");
  await writeFileAt(h.repo, "deleted.txt", "original\n");
  await commitAll(h.repo, "tracked fixture");
}

/** One dirty case per snapshot requirement, plus an ignored file that must not travel. */
async function dirtyWorktree(path: string): Promise<void> {
  await writeFileAt(path, "modified.txt", "modified\n");
  await writeFileAt(path, "staged.txt", "staged\n");
  await git(path, ["add", "staged.txt"]);
  await writeFileAt(path, "unstaged.txt", "unstaged\n");
  await rm(join(path, "deleted.txt"));
  await writeFileAt(path, "untracked.txt", "untracked\n");
  await writeFileAt(path, "ignored.log", "ignored\n");
}

function requireChild(child: WorkspaceRecord | null): WorkspaceRecord {
  if (child === null) throw new Error("expected a child workspace");
  return child;
}

function snapshotRef(workspaceId: string): string {
  return `refs/pi-workspaces/snapshots/${workspaceId}`;
}

describe("child workspace based on the parent snapshot", () => {
  it("materializes tracked, staged, unstaged, deleted and eligible untracked state", async () => {
    await seedTrackedFiles();
    const parent = await createRootWorkspace(h.context());
    await dirtyWorktree(parent.path);
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });

    const child = requireChild(
      await createChildWorkspace(
        h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
      ),
    );

    expect(await readText(child.path, "modified.txt")).toBe("modified\n");
    expect(await readText(child.path, "staged.txt")).toBe("staged\n");
    expect(await readText(child.path, "unstaged.txt")).toBe("unstaged\n");
    expect(existsSync(join(child.path, "deleted.txt"))).toBe(false);
    expect(await readText(child.path, "untracked.txt")).toBe("untracked\n");
    expect(existsSync(join(child.path, "ignored.log"))).toBe(false);
    // The snapshot is materialized as a clean checkout of the captured tree.
    expect(await git(child.path, ["status", "--porcelain"])).toBe("");
  });

  it("leaves the parent status, index, HEAD, branch and working files untouched", async () => {
    await seedTrackedFiles();
    const parent = await createRootWorkspace(h.context());
    await dirtyWorktree(parent.path);
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const before = await worktreeFacts(parent.path);

    const child = requireChild(
      await createChildWorkspace(
        h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
      ),
    );
    const after = await worktreeFacts(parent.path);

    expect(after.status).toBe(before.status);
    expect(after.head).toBe(before.head);
    expect(after.branch).toBe(before.branch);
    expect(after.stash).toBe(before.stash);
    expect(after.index.equals(before.index)).toBe(true);
    expect(await readText(parent.path, "modified.txt")).toBe("modified\n");
    expect(await readText(parent.path, "staged.txt")).toBe("staged\n");
    expect(await readText(parent.path, "unstaged.txt")).toBe("unstaged\n");
    expect(await readText(parent.path, "untracked.txt")).toBe("untracked\n");
    expect(existsSync(join(parent.path, "deleted.txt"))).toBe(false);
    // The child is detached and the parent branch is still the only one pointing at its HEAD.
    expect(child.branch).toBeNull();
    expect((await git(child.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("HEAD");
  });

  it("records the snapshot as baseRevision and keeps it reachable through a private ref", async () => {
    await seedTrackedFiles();
    const parent = await createRootWorkspace(h.context());
    await dirtyWorktree(parent.path);
    const parentHead = (await git(parent.path, ["rev-parse", "HEAD"])).trim();
    const parentBranch = (await git(parent.path, ["symbolic-ref", "--short", "HEAD"])).trim();
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });

    const child = requireChild(
      await createChildWorkspace(
        h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
      ),
    );

    const snapshot = child.baseRevision;
    expect(snapshot).not.toBeNull();
    expect(snapshot).not.toBe(parentHead);
    expect((await git(h.repo, ["rev-parse", "--verify", snapshotRef(child.id)])).trim()).toBe(
      snapshot,
    );
    expect((await git(child.path, ["rev-parse", "HEAD"])).trim()).toBe(snapshot);
    expect(await git(h.repo, ["show", `${snapshot}:modified.txt`])).toBe("modified\n");
    // Nothing user-facing points at the snapshot: the parent branch still ends at its own HEAD.
    expect((await git(h.repo, ["rev-parse", `refs/heads/${parentBranch}`])).trim()).toBe(
      parentHead,
    );
    expect(
      (
        await tryGit(h.repo, ["branch", "--contains", snapshot ?? "", "--format=%(refname:short)"])
      )?.trim(),
    ).toBe("");
  });

  it("bases and provisions a verify child the same way", async () => {
    await seedTrackedFiles();
    const config = testConfig({ provisioning: { allowlist: [".env"] } });
    const parent = await createRootWorkspace(h.context({ config }));
    await dirtyWorktree(parent.path);
    await writeFileAt(parent.path, ".env", "DUMMY=verify\n");
    const delegation = h.registry.delegations.create({
      role: "verify",
      parentWorkspaceId: parent.id,
    });

    const child = requireChild(
      await createChildWorkspace(
        h.context({
          config,
          parentWorkspaceId: parent.id,
          role: "verify",
          delegationId: delegation.id,
        }),
      ),
    );

    expect(child.kind).toBe("verify");
    expect(await readText(child.path, "modified.txt")).toBe("modified\n");
    expect(await readText(child.path, ".env")).toBe("DUMMY=verify\n");
    expect(child.baseRevision).not.toBeNull();
    expect((await git(h.repo, ["rev-parse", "--verify", snapshotRef(child.id)])).trim()).toBe(
      child.baseRevision,
    );
  });

  it("marks the creation failed when the parent cannot be snapshotted", async () => {
    // LFS-attributed tracked content cannot be captured without losing data.
    await writeFileAt(h.repo, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    await writeFileAt(h.repo, "data.bin", "placeholder\n");
    await commitAll(h.repo, "lfs attribute");
    const parent = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const before = await worktreeFacts(parent.path);

    const error = await createChildWorkspace(
      h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(UnsupportedContentError);
    expect((error as Error).message).toContain("Git LFS");
    const failed = h.registry.workspaces.list({ creationState: "failed" });
    expect(failed).toHaveLength(1);
    expect(
      h.registry.workspaces.list({ parentWorkspaceId: parent.id, creationState: "created" }),
    ).toHaveLength(0);
    expect(h.registry.delegations.get(delegation.id)?.childWorkspaceId).toBeNull();
    const journal = h.registry.journal.list({ operation: "workspace_child_create" }).at(-1);
    expect(journal?.state).toBe("failed");
    expect(String((journal?.payload as { error?: unknown } | null)?.error)).toContain("Git LFS");
    // The failure created no worktree and published no snapshot ref.
    expect(existsSync((failed[0] as WorkspaceRecord).path)).toBe(false);
    expect(
      await tryGit(h.repo, [
        "rev-parse",
        "--verify",
        snapshotRef((failed[0] as WorkspaceRecord).id),
      ]),
    ).toBeNull();
    const after = await worktreeFacts(parent.path);
    expect(after.status).toBe(before.status);
    expect(after.head).toBe(before.head);
    expect(after.index.equals(before.index)).toBe(true);
  });
});
