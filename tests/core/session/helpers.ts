import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defaultConfig, type WorkspaceConfig } from "../../../src/core/config.ts";
import { newId, shortId } from "../../../src/core/ids.ts";
import type { Registry } from "../../../src/core/registry/index.ts";
import { openRegistry } from "../../../src/core/registry/index.ts";
import type {
  Lifecycle,
  Provenance,
  RepositoryRecord,
  WorkspaceKind,
  WorkspaceRecord,
} from "../../../src/core/types.ts";
import { commitAll, git, makeRepo } from "../git/helpers.ts";

export interface AddWorkspaceOptions {
  id?: string;
  path?: string;
  directory?: string;
  displayName?: string;
  /** null creates a detached worktree; ignored when `worktree` is false. */
  branch?: string | null;
  baseRevision?: string | null;
  kind?: WorkspaceKind;
  lifecycle?: Lifecycle;
  namingSource?: "provisional" | "manual" | "odd";
  provenance?: Provenance;
  parentWorkspaceId?: string | null;
  /** Create the Git worktree at the recorded path (default true). */
  worktree?: boolean;
}

export interface SessionFixture {
  /** Temporary directory owning the repository and its sibling workspaces. */
  root: string;
  repo: string;
  stateDir: string;
  registry: Registry;
  repository: RepositoryRecord;
  config: WorkspaceConfig;
  /** Commit every workspace is created from. */
  base: string;
  addWorkspace(options?: AddWorkspaceOptions): Promise<WorkspaceRecord>;
  /** Register the session (when needed) and record its association with the workspace. */
  associate(sessionId: string, workspaceId: string, cwd?: string): void;
  cleanup(): Promise<void>;
}

/** Documented Pi session header line (docs/session-format.md). */
export function sessionHeader(input: {
  id: string;
  cwd: string;
  timestamp: string;
  version?: number;
}): string {
  return JSON.stringify({
    type: "session",
    version: input.version ?? 3,
    id: input.id,
    timestamp: input.timestamp,
    cwd: input.cwd,
  });
}

/** A conversation message entry carrying an entry timestamp and a message timestamp. */
export function sessionMessage(input: { timestamp: string; text?: string }): string {
  return JSON.stringify({
    type: "message",
    id: `entry-${input.timestamp}`,
    parentId: null,
    timestamp: input.timestamp,
    message: {
      role: "user",
      content: input.text ?? "hello",
      timestamp: Date.parse(input.timestamp),
    },
  });
}

/** A session metadata entry: the visible name a `/name` sets. */
export function sessionInfo(input: { timestamp: string; name: string | null }): string {
  return JSON.stringify({
    type: "session_info",
    id: `info-${input.timestamp}`,
    parentId: null,
    timestamp: input.timestamp,
    name: input.name,
  });
}

/** Write a JSONL session-shaped file, creating its directory. */
export async function writeSessionFile(file: string, lines: readonly string[]): Promise<string> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${lines.join("\n")}\n`);
  return file;
}

/**
 * Isolated session fixture: a real Git repository, a registry and a lock directory outside the
 * worktree, plus cleanup of both after the test.
 */
export async function setupSession(): Promise<SessionFixture> {
  const fixture = await makeRepo();
  const base = await commitAll(fixture.repo, "base");
  const stateDir = await mkdtemp(join(tmpdir(), "pi-ws-session-state-"));
  const registry = openRegistry(join(stateDir, "registry.db"));
  const commonDir = resolve(
    fixture.repo,
    (await git(fixture.repo, ["rev-parse", "--git-common-dir"])).trim(),
  );
  const repository = registry.repositories.upsert({ commonDir, primaryPath: fixture.repo });
  const config = defaultConfig;
  let closed = false;

  async function addWorkspace(options: AddWorkspaceOptions = {}): Promise<WorkspaceRecord> {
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

  function associate(sessionId: string, workspaceId: string, cwd?: string): void {
    registry.sessions.upsert({ id: sessionId, repositoryId: repository.id });
    const workspace = registry.workspaces.get(workspaceId);
    registry.associations.append({
      sessionId,
      workspaceId,
      cwd: cwd ?? workspace?.path ?? fixture.repo,
    });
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
    associate,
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
