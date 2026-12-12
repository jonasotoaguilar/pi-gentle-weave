import { existsSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorktree, resolveRepository } from "../../../lib/git/index.ts";
import {
  adoptExternalWorktree,
  archiveWorkspace,
  createRootWorkspace,
  eligibilityForProvisionalCleanup,
  emptyWorkspaceCleanupCandidates,
  reconcileOnStartup,
  removeWorkspace,
  resolveDelegationParent,
} from "../../../lib/lifecycle/index.ts";
import type { RepositoryId, WorkspaceRecord } from "../../../lib/types.ts";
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
  });

  it("retires a session workspace that is archived when the launch names no workspace", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    await archiveWorkspace({ ...h.context(), workspaceId: session.id });
    // The directory is untouched: the lifecycle alone already rules the workspace out as a parent.
    expect(existsSync(session.path)).toBe(true);
    const before = h.registry.workspaces.list();

    const resolved = await resolveDelegationParent({
      ...h.context(),
      repositoryId: await repositoryId(),
      sessionWorkspaceId: session.id,
      workspaceRoot: null,
    });

    expect(resolved.kind).toBe("retired");
    if (resolved.kind !== "retired") throw new Error("expected a retired parent");
    expect(resolved.workspace.id).toBe(session.id);
    expect(resolved.reasons).toEqual(["the registry lifecycle is archived"]);
    expect(h.registry.workspaces.list()).toEqual(before);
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
    expect(h.registry.workspaces.list()).toHaveLength(2);
  });

  it("reports an unmanaged worktree as external without registering it", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const path = await unmanagedWorktree("shared");
    const before = h.registry.workspaces.list();

    const first = await externalParent(session, path);

    expect(first.kind).toBe("external");
    if (first.kind !== "external") throw new Error("expected an external parent");
    expect(first.path).toBe(path);
    // Resolution decides; registration belongs to the delegation entry actually prepared.
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(before);

    // Registered implicitly for delegation: it is a worktree of this clone, not a copy or rename.
    const adopted = await adoptExternalWorktree({ ...h.context(), repoPath: h.repo, path });

    expect(adopted.path).toBe(path);
    expect(adopted.provenance).toBe("external");
    expect(adopted.kind).toBe("root");
    expect(adopted.lifecycle).toBe("active");
    expect(adopted.displayName).toBe("shared");
    expect(existsSync(path)).toBe(true);

    const second = await externalParent(session, path);

    expect(second.kind).toBe("workspace");
    if (second.kind !== "workspace") throw new Error("expected a workspace parent");
    expect(second.workspace.id).toBe(adopted.id);
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(1);
  });

  it("reports an unmanaged worktree replaced by a file as not a directory", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const path = await unmanagedWorktree("replaced-by-file");
    await rm(path, { recursive: true, force: true });
    await writeFile(path, "not a directory\n", "utf8");
    const before = h.registry.workspaces.list();

    const resolved = await externalParent(session, path);

    expect(resolved.kind).toBe("notDirectory");
    if (resolved.kind !== "notDirectory") throw new Error("expected a dead parent path");
    expect(resolved.path).toBe(path);
    expect(h.registry.workspaces.list()).toEqual(before);
  });

  it("retires a parent whose registry record is archived", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const archived = await createRootWorkspace({ ...h.context(), name: "archived" });
    await archiveWorkspace({ ...h.context(), workspaceId: archived.id });
    // The directory is still on disk: the lifecycle alone already rules it out as a parent.
    expect(existsSync(archived.path)).toBe(true);
    const before = h.registry.workspaces.list();

    const resolved = await externalParent(session, archived.path);

    expect(resolved.kind).toBe("retired");
    if (resolved.kind !== "retired") throw new Error("expected a retired parent");
    expect(resolved.workspace.id).toBe(archived.id);
    expect(resolved.reasons).toEqual(["the registry lifecycle is archived"]);
    expect(h.registry.workspaces.list()).toEqual(before);
  });

  it("retires a parent whose directory no longer exists", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const gone = await createRootWorkspace({ ...h.context(), name: "gone" });
    await rm(gone.path, { recursive: true, force: true });

    const resolved = await externalParent(session, gone.path);

    expect(resolved.kind).toBe("retired");
    if (resolved.kind !== "retired") throw new Error("expected a retired parent");
    expect(resolved.workspace.id).toBe(gone.id);
    expect(resolved.reasons).toEqual(["its directory no longer exists"]);
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
  });

  it("retires a parent whose directory was replaced by a file", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const replaced = await createRootWorkspace({ ...h.context(), name: "replaced" });
    const before = h.registry.workspaces.list();
    await rm(replaced.path, { recursive: true, force: true });
    await writeFile(replaced.path, "not a directory");

    const resolved = await externalParent(session, replaced.path);

    expect(resolved.kind).toBe("retired");
    if (resolved.kind !== "retired") throw new Error("expected a retired parent");
    expect(resolved.workspace.id).toBe(replaced.id);
    expect(resolved.reasons).toEqual(["its directory no longer exists"]);
    expect(h.registry.workspaces.list()).toEqual(before);
  });

  it("retires a parent whose ancestor directory was replaced by a file", async () => {
    const session = await createRootWorkspace({ ...h.context(), name: "session" });
    const nested = await createRootWorkspace({ ...h.context(), name: "nested" });
    const ancestor = dirname(nested.path);
    await rm(ancestor, { recursive: true, force: true });
    await writeFile(ancestor, "not a directory");
    const before = h.registry.workspaces.list();

    // `stat` answers ENOTDIR here; a liveness check must report the parent as gone, not throw.
    const resolved = await externalParent(session, nested.path);

    expect(resolved.kind).toBe("retired");
    if (resolved.kind !== "retired") throw new Error("expected a retired parent");
    expect(resolved.workspace.id).toBe(nested.id);
    expect(resolved.reasons).toEqual(["its directory no longer exists"]);
    expect(h.registry.workspaces.list()).toEqual(before);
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
    if (resolved.kind !== "external") throw new Error("expected an external parent");
    return await adoptExternalWorktree({ ...h.context(), repoPath: h.repo, path: resolved.path });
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
