import { existsSync } from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWorktree,
  listWorktrees,
  moveWorktree,
  readIdentityMarker,
  resolveRepository,
  writeIdentityMarker,
} from "../../../lib/git/index.ts";
import { newId, shortId } from "../../../lib/ids.ts";
import {
  AdoptionRefusedError,
  adoptExternalWorktree,
  createRootWorkspace,
  externalWorktrees,
  reconcileOnStartup,
  removeWorkspace,
} from "../../../lib/lifecycle/index.ts";

import { type LifecycleFixture, setupLifecycle } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

async function seedRepository() {
  const info = await resolveRepository(h.repo);
  return h.registry.repositories.upsert({
    commonDir: info.commonDir,
    primaryPath: info.primaryPath,
  });
}

describe("reconcileOnStartup", () => {
  it("marks a workspace whose directory disappeared as missing", async () => {
    const workspace = await createRootWorkspace(h.context());
    await rm(workspace.path, { recursive: true, force: true });

    const result = await reconcileOnStartup(h.context());

    expect(result.missing.map((record) => record.id)).toEqual([workspace.id]);
    expect(h.registry.workspaces.get(workspace.id)?.lifecycle).toBe("missing");
  });

  it("clears close automatically when the same worktree path reappears on disk", async () => {
    const workspace = await createRootWorkspace(h.context());
    await removeWorkspace(h.context({ workspaceId: workspace.id }));
    expect(h.registry.workspaces.get(workspace.id)?.closed).toBe(true);
    expect(existsSync(workspace.path)).toBe(false);

    await createWorktree({
      repoPath: h.repo,
      path: workspace.path,
      startPoint: String(workspace.branch),
    });

    const result = await reconcileOnStartup(h.context());
    const reopened = h.registry.workspaces.get(workspace.id);
    expect(result.reopened?.map((record) => record.id)).toEqual([workspace.id]);
    expect(reopened?.closed).toBe(false);
    expect(reopened?.lifecycle).toBe("active");
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("keeps a removed workspace listed as closed when its path stays absent", async () => {
    const workspace = await createRootWorkspace(h.context());
    await removeWorkspace(h.context({ workspaceId: workspace.id }));

    const result = await reconcileOnStartup(h.context());

    expect(result.missing.map((record) => record.id)).not.toContain(workspace.id);
    const record = h.registry.workspaces.get(workspace.id);
    expect(record?.closed).toBe(true);
    expect(record?.lifecycle).toBe("archived");
  });

  it("records an externally moved worktree as pending confirmation without changing its path", async () => {
    const workspace = await createRootWorkspace(h.context());
    const movedPath = join(h.root, "elsewhere", "moved");
    await mkdir(dirname(movedPath), { recursive: true });
    await moveWorktree(h.repo, workspace.path, movedPath);

    const result = await reconcileOnStartup(h.context());

    expect(result.moved).toHaveLength(1);
    expect(result.moved[0]).toEqual({
      workspaceId: workspace.id,
      fromPath: workspace.path,
      toPath: await realpath(movedPath),
      adminDir: workspace.gitAdminDir,
    });
    expect(h.registry.workspaces.get(workspace.id)?.path).toBe(workspace.path);
    expect(
      h.registry.journal.list({ operation: "workspace_external_move", state: "started" }),
    ).toHaveLength(1);

    await reconcileOnStartup(h.context());
    expect(
      h.registry.journal.list({ operation: "workspace_external_move", state: "started" }),
    ).toHaveLength(1);
  });

  it("lists unmanaged worktrees as external and adopts nothing automatically", async () => {
    const worktreePath = join(h.root, "external-checkout");
    await createWorktree({
      repoPath: h.repo,
      path: worktreePath,
      branch: "external-branch",
      startPoint: "HEAD",
    });
    const canonical = await realpath(worktreePath);

    const result = await reconcileOnStartup(h.context());

    expect(result.external.map((entry) => entry.path)).toEqual([canonical]);
    expect(result.external[0]?.provenance).toBe("external");
    expect(h.registry.workspaces.list()).toHaveLength(0);
    expect(existsSync(worktreePath)).toBe(true);

    const listed = await externalWorktrees({ repoPath: h.repo, registry: h.registry });
    expect(listed.map((entry) => entry.path)).toEqual([canonical]);
    expect(listed[0]?.branch).toBe("external-branch");
  });

  it("finishes an interrupted creation idempotently and writes its identity marker", async () => {
    const repository = await seedRepository();
    const id = newId();
    const short = shortId(id);
    // A legacy interrupted-creation row, as older builds recorded it.
    const path = join(h.root, ".pi-worktrees", `repo-${short}`);
    const branch = `workspace/${short}`;
    await createWorktree({ repoPath: h.repo, path, branch, startPoint: "HEAD" });
    h.registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: "root",
      provenance: "automatic",
      displayName: `workspace-${short}`,
      namingSource: "manual",
      lifecycle: "provisional",
      path,
      branch,
    });

    const result = await reconcileOnStartup(h.context());

    expect(result.finished.map((record) => record.id)).toEqual([id]);
    const record = h.registry.workspaces.get(id);
    expect(record?.creationState).toBe("created");
    expect(record?.gitAdminDir).not.toBeNull();
    expect(await readIdentityMarker(record?.gitAdminDir ?? "")).toBe(id);

    const again = await reconcileOnStartup(h.context());
    expect(again.finished).toHaveLength(0);
    expect(h.registry.workspaces.list()).toHaveLength(1);
  });

  it("marks an interrupted creation with nothing on disk as failed", async () => {
    const repository = await seedRepository();
    const id = newId();
    const short = shortId(id);
    h.registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: "root",
      provenance: "automatic",
      displayName: `workspace-${short}`,
      namingSource: "manual",
      lifecycle: "provisional",
      path: join(h.root, ".pi-worktrees", `repo-${short}`),
    });

    const result = await reconcileOnStartup(h.context());

    expect(result.failed.map((record) => record.id)).toEqual([id]);
    expect(h.registry.workspaces.get(id)?.creationState).toBe("failed");
    expect(h.registry.workspaces.get(id)?.path).toBe(
      join(h.root, ".pi-worktrees", `repo-${short}`),
    );
  });
});

describe("adoptExternalWorktree", () => {
  it("adopts an unmanaged worktree explicitly and records external provenance", async () => {
    const worktreePath = join(h.root, "adopt-me");
    await createWorktree({
      repoPath: h.repo,
      path: worktreePath,
      branch: "adopt-me",
      startPoint: "HEAD",
    });

    const adopted = await adoptExternalWorktree(h.context({ path: worktreePath }));

    expect(adopted.provenance).toBe("external");
    expect(adopted.lifecycle).toBe("active");
    expect(adopted.creationState).toBe("created");
    expect(adopted.path).toBe(await realpath(worktreePath));
    expect(adopted.branch).toBe("adopt-me");
    expect(adopted.gitAdminDir).not.toBeNull();
    expect(await readIdentityMarker(adopted.gitAdminDir ?? "")).toBe(adopted.id);
    expect(await externalWorktrees({ repoPath: h.repo, registry: h.registry })).toHaveLength(0);
  });

  it("refuses to adopt a path that is not a worktree of the repository", async () => {
    const promise = adoptExternalWorktree(h.context({ path: join(h.root, "missing") }));

    await expect(promise).rejects.toBeInstanceOf(AdoptionRefusedError);
    expect(h.registry.workspaces.list()).toHaveLength(0);
  });

  it("names an adopted worktree whose basename slugifies to nothing without a provisional name", async () => {
    const worktreePath = join(h.root, "---");
    await createWorktree({
      repoPath: h.repo,
      path: worktreePath,
      branch: "adoptable",
      startPoint: "HEAD",
    });

    const adopted = await adoptExternalWorktree(h.context({ path: worktreePath }));

    expect(adopted.displayName).toBe("workspace");
    expect(adopted.namingSource).toBe("manual");
    expect(adopted.lifecycle).toBe("active");
  });

  it("refuses adoption when the identity marker belongs to another workspace", async () => {
    const managed = await createRootWorkspace(h.context());
    const worktreePath = join(h.root, "foreign");
    await createWorktree({
      repoPath: h.repo,
      path: worktreePath,
      branch: "foreign",
      startPoint: "HEAD",
    });
    const canonical = await realpath(worktreePath);
    const entry = (await listWorktrees(h.repo)).find((candidate) => candidate.path === canonical);
    await writeIdentityMarker(entry?.adminDir ?? "", managed.id);

    const promise = adoptExternalWorktree(h.context({ path: worktreePath }));

    await expect(promise).rejects.toBeInstanceOf(AdoptionRefusedError);
    expect(h.registry.workspaces.list()).toHaveLength(1);
  });

  it("refuses to adopt the primary checkout", async () => {
    const promise = adoptExternalWorktree(h.context({ path: h.repo }));

    await expect(promise).rejects.toBeInstanceOf(AdoptionRefusedError);
  });
});
