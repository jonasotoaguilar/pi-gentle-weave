import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultConfig, type WorkspaceConfig } from "../../../src/core/config.ts";
import { newId, shortId } from "../../../src/core/ids.ts";
import type { Registry } from "../../../src/core/registry/index.ts";
import { openRegistry } from "../../../src/core/registry/index.ts";
import type {
  Lifecycle,
  Provenance,
  RepositoryRecord,
  SessionRecord,
  WorkspaceKind,
  WorkspaceRecord,
} from "../../../src/core/types.ts";
import { commitAll, git, makeRepo, writeFileAt } from "../git/helpers.ts";

export interface AddCleanupWorkspaceOptions {
  id?: string;
  path?: string;
  directory?: string;
  displayName?: string;
  branch?: string | null;
  baseRevision?: string | null;
  kind?: WorkspaceKind;
  lifecycle?: Lifecycle;
  namingSource?: "provisional" | "manual" | "odd";
  provenance?: Provenance;
  parentWorkspaceId?: string | null;
  worktree?: boolean;
}

export interface CleanupFixtureFiles {
  path: string;
  content?: string;
  size?: number;
}

export interface CleanupFixture {
  root: string;
  repo: string;
  stateDir: string;
  registry: Registry;
  repository: RepositoryRecord;
  config: WorkspaceConfig;
  base: string;
  addWorkspace(options?: AddCleanupWorkspaceOptions): Promise<WorkspaceRecord>;
  addSession(
    workspaceId: string,
    options?: { id?: string; meaningful?: boolean; file?: string | null; name?: string | null },
  ): SessionRecord;
  addRepository(primaryPath: string, commonDir: string): RepositoryRecord;
  cleanup(): Promise<void>;
}

/**
 * Isolated cleanup fixture: a real Git repository holding `data.bin` (100 kB by default), a
 * registry and a lock directory outside the worktree.
 */
export async function setupCleanup(files?: CleanupFixtureFiles[]): Promise<CleanupFixture> {
  const fixture = await makeRepo();
  const content = files ?? [{ path: "data.bin", size: 100_000 }];
  for (const file of content) {
    const body = file.content ?? "x".repeat(file.size ?? 0);
    await writeFileAt(fixture.repo, file.path, body);
  }
  const base = await commitAll(fixture.repo, "base");
  const stateDir = await mkdtemp(join(tmpdir(), "pi-ws-cleanup-state-"));
  const registry = openRegistry(join(stateDir, "registry.db"));
  const commonDir = resolve(
    fixture.repo,
    (await git(fixture.repo, ["rev-parse", "--git-common-dir"])).trim(),
  );
  const repository = registry.repositories.upsert({ commonDir, primaryPath: fixture.repo });
  const config = defaultConfig;
  let closed = false;

  async function addWorkspace(options: AddCleanupWorkspaceOptions = {}): Promise<WorkspaceRecord> {
    const id = options.id ?? newId();
    const short = shortId(id);
    const worktree = options.worktree ?? true;
    const path = options.path ?? join(fixture.root, options.directory ?? `ws-${short}`);
    const branch = options.branch === undefined ? `workspace/${short}` : options.branch;
    if (worktree) {
      if (branch === null) {
        await git(fixture.repo, ["worktree", "add", "-q", "--detach", path]);
      } else {
        await git(fixture.repo, ["worktree", "add", "-q", "-b", branch, path]);
      }
    }
    const gitAdminDir = worktree
      ? (await git(path, ["rev-parse", "--absolute-git-dir"])).trim()
      : null;
    registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: options.kind ?? "root",
      provenance: options.provenance ?? "automatic",
      displayName: options.displayName ?? `workspace-${short}`,
      namingSource: options.namingSource ?? "provisional",
      path,
      branch,
      baseRevision: options.baseRevision === undefined ? base : options.baseRevision,
      parentWorkspaceId: options.parentWorkspaceId ?? null,
      lifecycle: "provisional",
    });
    return registry.workspaces.markCreated(id, {
      gitAdminDir,
      branch,
      baseRevision: options.baseRevision === undefined ? base : options.baseRevision,
      lifecycle: options.lifecycle ?? "active",
    });
  }

  function addSession(
    workspaceId: string,
    options: {
      id?: string;
      meaningful?: boolean;
      file?: string | null;
      name?: string | null;
    } = {},
  ): SessionRecord {
    const id = options.id ?? newId();
    const session = registry.sessions.upsert({
      id,
      repositoryId: repository.id,
      file: options.file ?? null,
      name: options.name ?? null,
      meaningful: options.meaningful ?? false,
    });
    const workspace = registry.workspaces.get(workspaceId);
    registry.associations.append({
      sessionId: id,
      workspaceId,
      cwd: workspace?.path ?? join(fixture.root, "unknown"),
    });
    return session;
  }

  return {
    root: fixture.root,
    repo: fixture.repo,
    stateDir,
    registry,
    repository,
    config,
    base,
    addWorkspace,
    addSession,
    addRepository(primaryPath: string, commonDir: string) {
      return registry.repositories.upsert({ primaryPath, commonDir });
    },
    async cleanup() {
      if (!closed) {
        closed = true;
        registry.close();
      }
      await rm(stateDir, { recursive: true, force: true });
      await rm(fixture.root, { recursive: true, force: true });
    },
  };
}

/** Write an untracked file into a workspace, making its worktree dirty. */
export async function dirtyWorkspace(path: string, name = "uncommitted.txt"): Promise<void> {
  await writeFile(join(path, name), "uncommitted work\n");
}
