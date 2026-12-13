import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ChildWorkspaceLimitError,
  createOrReuseOddWorkspace,
  createRootWorkspace,
  createSubWorkspace,
  removeChildWorkspace,
  subWorkspaceName,
} from "../../../lib/lifecycle/index.ts";
import { findOddOwner } from "../../../lib/session/index.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { commitAll, git, readText, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle, testConfig } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

function requireChild(child: WorkspaceRecord | null): WorkspaceRecord {
  if (child === null) throw new Error("expected a sub-workspace");
  return child;
}

/** A root workspace that owns one ODD, named after the ODD title. */
async function oddParent(): Promise<WorkspaceRecord> {
  const result = await createOrReuseOddWorkspace(
    h.context({ oddPath: "odd/tasks/my-feature.md", oddTitle: "My Cool Feature!" }),
  );
  return result.workspace;
}

describe("subWorkspaceName", () => {
  it("derives `<odd-slug>--<role>` for a parent that owns an ODD", async () => {
    const parent = await oddParent();
    expect(parent.displayName).toBe("my-cool-feature");

    expect(subWorkspaceName(parent, "worker")).toBe("my-cool-feature--worker");
    expect(subWorkspaceName(parent, "verify")).toBe("my-cool-feature--verify");
  });

  it("falls back to the parent workspace name plus the role suffix when no ODD is bound", async () => {
    const parent = await createRootWorkspace({ ...h.context(), name: "session" });
    expect(parent.primaryOdd).toBeNull();
    expect(parent.activeOdd).toBeNull();

    expect(subWorkspaceName(parent, "worker")).toBe("session--worker");
  });
});

describe("createSubWorkspace", () => {
  it("creates a delegated sub-workspace from the parent branch HEAD carrying the parent ODD refs", async () => {
    const parent = await oddParent();
    await writeFileAt(parent.path, "parent-work.txt", "parent work\n");
    const parentHead = await commitAll(parent.path, "parent branch work");
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });

    const child = requireChild(
      await createSubWorkspace(
        h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
      ),
    );

    expect(child.displayName).toBe("my-cool-feature--worker");
    expect(child.kind).toBe("worker");
    expect(child.provenance).toBe("delegated");
    expect(child.lifecycle).toBe("provisional");
    expect(child.parentWorkspaceId).toBe(parent.id);
    expect(child.primaryOdd).toEqual(parent.primaryOdd);
    expect(child.activeOdd).toBe(parent.activeOdd);
    expect(child.branch).toMatch(/^my-cool-feature-worker-/);
    expect(child.baseRevision).toBe(parentHead);
    expect((await git(child.path, ["rev-parse", "HEAD"])).trim()).toBe(parentHead);
    expect((await git(h.repo, ["rev-parse", `refs/heads/${child.branch}`])).trim()).toBe(
      parentHead,
    );
    expect((await git(child.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      child.branch,
    );
    expect(await readText(child.path, "parent-work.txt")).toBe("parent work\n");
    expect(h.registry.delegations.get(delegation.id)?.childWorkspaceId).toBe(child.id);
    expect(h.registry.workspaces.get(child.id)).toEqual(child);
  });

  it("lets the child see uncommitted parent work through the snapshot base", async () => {
    const parent = await oddParent();
    await writeFileAt(parent.path, "tracked.txt", "committed\n");
    const parentHead = await commitAll(parent.path, "tracked");
    await writeFileAt(parent.path, "tracked.txt", "dirty parent edit\n");
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });

    const child = requireChild(
      await createSubWorkspace(
        h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
      ),
    );

    expect(await readText(child.path, "tracked.txt")).toBe("dirty parent edit\n");
    expect(child.baseRevision).not.toBeNull();
    expect(child.baseRevision).not.toBe(parentHead);
    expect((await git(child.path, ["rev-parse", "HEAD"])).trim()).toBe(child.baseRevision);
    expect((await git(parent.path, ["rev-parse", "HEAD"])).trim()).toBe(parentHead);
    expect(await readText(parent.path, "tracked.txt")).toBe("dirty parent edit\n");
  });

  it("falls back to the parent name plus role when no ODD is bound", async () => {
    const parent = await createRootWorkspace({ ...h.context(), name: "session" });
    const delegation = h.registry.delegations.create({
      role: "verify",
      parentWorkspaceId: parent.id,
    });

    const child = requireChild(
      await createSubWorkspace(
        h.context({ parentWorkspaceId: parent.id, role: "verify", delegationId: delegation.id }),
      ),
    );

    expect(child.displayName).toBe("session--verify");
    expect(child.namingSource).toBe("manual");
    expect(child.lifecycle).toBe("provisional");
    expect(child.kind).toBe("verify");
    expect(child.provenance).toBe("delegated");
    expect(child.primaryOdd).toBeNull();
    expect(child.activeOdd).toBeNull();
  });

  it("is never returned as the ODD owner, even while carrying the parent ODD refs", async () => {
    const parent = await oddParent();
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const child = requireChild(
      await createSubWorkspace(
        h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
      ),
    );
    expect(child.primaryOdd).toEqual(parent.primaryOdd);

    expect(findOddOwner(h.registry, parent.repositoryId, "odd/tasks/my-feature.md")?.id).toBe(
      parent.id,
    );

    h.registry.workspaces.setOdd(parent.id, { primaryOdd: null, activeOdd: null });
    expect(findOddOwner(h.registry, parent.repositoryId, "odd/tasks/my-feature.md")).toBeNull();
  });

  it("registers the sub-workspace so a worktree scan already sees it as managed", async () => {
    const parent = await oddParent();
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const child = requireChild(
      await createSubWorkspace(
        h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
      ),
    );

    const registered = h.registry.workspaces
      .list({ repositoryId: parent.repositoryId })
      .map((workspace) => workspace.path);
    expect(registered).toContain(child.path);
    expect(existsSync(child.path)).toBe(true);
  });

  it("is cleaned through the existing child-removal path with its parent as boundary", async () => {
    const parent = await oddParent();
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const child = requireChild(
      await createSubWorkspace(
        h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
      ),
    );
    h.registry.delegations.setExecutionStatus(delegation.id, "succeeded");

    const removed = await removeChildWorkspace({
      ...h.context(),
      workspaceId: child.id,
      reason: "test cleanup",
    });

    expect(removed.workspace.lifecycle).toBe("archived");
    expect(removed.workspace.parentWorkspaceId).toBe(parent.id);
    expect(removed.removedPath).toBe(child.path);
    expect(existsSync(child.path)).toBe(false);
    expect(existsSync(parent.path)).toBe(true);
  });

  it("refuses while the configured child concurrency bound is reached", async () => {
    const config = testConfig({ retention: { maxConcurrentChildren: 1 } });
    const parent = await createOrReuseOddWorkspace(
      h.context({ config, oddPath: "odd/tasks/my-feature.md", oddTitle: "My Cool Feature!" }),
    );
    const first = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.workspace.id,
    });
    const second = h.registry.delegations.create({
      role: "verify",
      parentWorkspaceId: parent.workspace.id,
    });

    await createSubWorkspace(
      h.context({
        config,
        parentWorkspaceId: parent.workspace.id,
        role: "worker",
        delegationId: first.id,
      }),
    );
    const promise = createSubWorkspace(
      h.context({
        config,
        parentWorkspaceId: parent.workspace.id,
        role: "verify",
        delegationId: second.id,
      }),
    );

    await expect(promise).rejects.toBeInstanceOf(ChildWorkspaceLimitError);
    expect(h.registry.workspaces.list({ parentWorkspaceId: parent.workspace.id })).toHaveLength(1);
  });

  it("creates no workspace for explore", async () => {
    const parent = await oddParent();
    const delegation = h.registry.delegations.create({
      role: "explore",
      parentWorkspaceId: parent.id,
    });

    const child = await createSubWorkspace(
      h.context({ parentWorkspaceId: parent.id, role: "explore", delegationId: delegation.id }),
    );

    expect(child).toBeNull();
    expect(h.registry.workspaces.list({ parentWorkspaceId: parent.id })).toHaveLength(0);
  });
});
