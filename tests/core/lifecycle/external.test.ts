import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorktree, resolveRepository } from "../../../src/core/git/index.ts";
import {
  archiveWorkspace,
  createRootWorkspace,
  eligibilityForProvisionalCleanup,
  emptyWorkspaceCleanupCandidates,
  reconcileOnStartup,
  removeWorkspace,
  resolveDelegationParent,
} from "../../../src/core/lifecycle/index.ts";
import type { RepositoryId, WorkspaceRecord } from "../../../src/core/types.ts";
import { blockerCodes, type LifecycleFixture, setupLifecycle } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

async function repositoryId(): Promise<RepositoryId> {
  const info = await resolveRepository(h.repo);
  return h.registry.repositories.upsert({
    commonDir: info.commonDir,
    primaryPath: info.primaryPath,
  }).id;
}

/** A worktree of this clone that no workspace owns yet. */
async function unmanagedWorktree(name: string): Promise<string> {
  const path = join(h.root, name);
  await createWorktree({
    repoPath: h.repo,
    path,
    branch: `external-${name}`,
    startPoint: "HEAD",
  });
  return await realpath(path);
}

async function externalParent(session: WorkspaceRecord, path: string) {
  return await resolveDelegationParent({
    ...h.context(),
    repositoryId: await repositoryId(),
    sessionWorkspaceId: session.id,
    workspaceRoot: path,
  });
}

describe("delegation parent resolution", () => {
  it("keeps the session worktree as the parent when the launch names none", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });

    const resolved = await resolveDelegationParent({
      ...h.context(),
      repositoryId: await repositoryId(),
      sessionWorkspaceId: session.id,
      workspaceRoot: null,
    });

    expect(resolved.kind).toBe("workspace");
    if (resolved.kind !== "workspace") throw new Error("expected a workspace parent");
    expect(resolved.workspace.id).toBe(session.id);
    expect(resolved.registered).toBe(true);
  });

  it("reports an unbound session with no launch field instead of inventing a parent", async () => {
    const resolved = await resolveDelegationParent({
      ...h.context(),
      repositoryId: await repositoryId(),
      sessionWorkspaceId: null,
      workspaceRoot: null,
    });

    expect(resolved.kind).toBe("unbound");
    expect(h.registry.workspaces.list()).toHaveLength(0);
  });

  it("uses another registered managed workspace without registering anything", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const other = await createRootWorkspace({ ...h.context(), name: "other" });

    const resolved = await externalParent(session, other.path);

    expect(resolved.kind).toBe("workspace");
    if (resolved.kind !== "workspace") throw new Error("expected a workspace parent");
    expect(resolved.workspace.id).toBe(other.id);
    expect(resolved.registered).toBe(true);
    expect(h.registry.workspaces.list()).toHaveLength(2);
  });

  it("registers an unmanaged worktree of the clone once, only for delegation", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const path = await unmanagedWorktree("shared");

    const first = await externalParent(session, path);

    expect(first.kind).toBe("workspace");
    if (first.kind !== "workspace") throw new Error("expected a workspace parent");
    expect(first.registered).toBe(false);
    expect(first.workspace.path).toBe(path);
    expect(first.workspace.provenance).toBe("external");
    expect(first.workspace.kind).toBe("root");
    expect(first.workspace.lifecycle).toBe("active");
    expect(existsSync(path)).toBe(true);
    // Registered implicitly: it is a worktree of this clone, not a copy or a rename.
    expect(first.workspace.displayName).toBe("shared");

    const second = await externalParent(session, path);

    expect(second.kind).toBe("workspace");
    if (second.kind !== "workspace") throw new Error("expected a workspace parent");
    expect(second.workspace.id).toBe(first.workspace.id);
    expect(second.registered).toBe(true);
    expect(second.workspace.displayName).toBe(first.workspace.displayName);
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(1);
  });

  it("refuses the protected primary checkout", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });

    const resolved = await externalParent(session, h.repo);

    expect(resolved.kind).toBe("primary");
    expect(h.registry.workspaces.list()).toHaveLength(1);
  });

  it("reports a path that is not a worktree of this clone as foreign", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const outside = join(h.root, "not-a-worktree");
    await mkdir(outside, { recursive: true });

    const resolved = await externalParent(session, outside);

    expect(resolved.kind).toBe("foreign");
    expect(h.registry.workspaces.list()).toHaveLength(1);
  });
});

describe("implicitly registered external worktrees", () => {
  async function registeredExternal(): Promise<WorkspaceRecord> {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const resolved = await externalParent(session, await unmanagedWorktree("delegation-target"));
    if (resolved.kind !== "workspace") throw new Error("expected a workspace parent");
    return resolved.workspace;
  }

  it("never enters the unused-workspace cleanup eligibility", async () => {
    const external = await registeredExternal();

    const eligibility = await eligibilityForProvisionalCleanup(external, h.context());
    const candidates = await emptyWorkspaceCleanupCandidates(h.context());

    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reasons).toContain("provenance:external");
    expect(candidates.map((candidate) => candidate.workspace.id)).not.toContain(external.id);
  });

  it("is refused by removal and archive", async () => {
    const external = await registeredExternal();

    const removal = await blockerCodes(
      removeWorkspace({ ...h.context(), workspaceId: external.id, discardDirty: true }),
    );
    const archive = await blockerCodes(
      archiveWorkspace({ ...h.context(), workspaceId: external.id }),
    );

    expect(removal).toContain("provenance:external");
    expect(archive).toContain("provenance:external");
    expect(h.registry.workspaces.get(external.id)?.lifecycle).toBe("active");
    expect(existsSync(external.path)).toBe(true);
  });

  it("stays out of reconciliation and is never moved", async () => {
    const external = await registeredExternal();

    const result = await reconcileOnStartup(h.context());

    expect(result.external).toEqual([]);
    expect(result.moved).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(h.registry.workspaces.get(external.id)?.path).toBe(external.path);
    expect(existsSync(external.path)).toBe(true);
  });
});
