import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRegistry, type Registry } from "../../../lib/registry/index.ts";
import { loadManagerData } from "../../../lib/tui/loader.ts";
import { commitAll, git, makeRepo, writeFileAt } from "../git/helpers.ts";

let root: string;
let repo: string;
let stateDir: string;
let registry: Registry;
let repositoryId: string;

beforeEach(async () => {
  const made = await makeRepo();
  root = made.root;
  repo = made.repo;
  await writeFileAt(repo, "base.txt", "base\n");
  await commitAll(repo, "base");
  stateDir = await mkdtemp(join(tmpdir(), "panel-unmanaged-"));
  registry = openRegistry(join(stateDir, "registry.db"));
  repositoryId = registry.repositories.upsert({
    commonDir: join(repo, ".git"),
    primaryPath: repo,
  }).id;
});

afterEach(async () => {
  registry.close();
  await rm(stateDir, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

describe("unmanaged worktrees in the panel loader", () => {
  it("hides a worktree created outside the registry (zero sessions), listing only the primary checkout (S4)", async () => {
    const path = join(root, "foreign");
    await git(repo, ["worktree", "add", "-q", "-b", "feat/foreign", path]);
    await writeFileAt(path, "work.txt", "x\n");
    await commitAll(path, "foreign work");

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-1",
      currentWorkspaceId: null,
      now: () => Date.now(),
    });

    // S4: only the primary checkout may be empty and listed; the unmanaged
    // worktree has zero sessions, so it is omitted (and not counted).
    expect(data.workspaces.some((workspace) => workspace.unmanaged === true)).toBe(false);
    expect(data.workspaces.some((workspace) => workspace.path === path)).toBe(false);
    expect(data.workspaces.map((workspace) => workspace.displayName)).toEqual(["primary checkout"]);
    const primary = data.workspaces[0];
    expect(primary?.isPrimaryCheckout).toBe(true);
    expect(primary?.sessionCount).toBe(0);
    expect(data.projects?.find((project) => project.isCurrent)?.workspaceCount).toBe(1);
  });

  it("does not list a registered isolated subagent worktree as an unmanaged row", async () => {
    const rootPath = join(root, "root-ws");
    await git(repo, ["worktree", "add", "-q", "-b", "feat/root", rootPath]);
    const rootRecord = registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId,
        kind: "root",
        provenance: "manual",
        displayName: "root-ws",
        namingSource: "odd",
        path: rootPath,
        branch: "feat/root",
      }).id,
      { lifecycle: "active" },
    );
    const childPath = join(rootPath, ".pi-worktrees", "pi-workspaces", ".workers", "c1");
    await git(repo, ["worktree", "add", "-q", "-b", "probe-worker-c1", childPath]);
    registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId,
        kind: "worker",
        provenance: "delegated",
        displayName: "probe-worker-c1",
        namingSource: "manual",
        path: childPath,
        branch: "probe-worker-c1",
        parentWorkspaceId: rootRecord.id,
      }).id,
      { lifecycle: "active" },
    );

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-1",
      currentWorkspaceId: null,
      now: () => Date.now(),
    });

    expect(data.workspaces.some((workspace) => workspace.path.includes("probe-worker-c1"))).toBe(
      false,
    );
    expect(data.workspaces.some((workspace) => workspace.branch === "probe-worker-c1")).toBe(false);
    expect(data.workspaces.map((workspace) => workspace.displayName)).toEqual(["primary checkout"]);
  });

  it("does not list an unmanaged worktree even while another live session is at its cwd (S4)", async () => {
    const path = join(root, "foreign-open");
    await git(repo, ["worktree", "add", "-q", "-b", "feat/foreign-open", path]);
    const cwd = realpathSync(path);
    const entry = {
      state: "working" as const,
      pid: null,
      cwd,
      taskTitle: null,
      sessionId: "someone-else",
      updatedAt: Date.now(),
    };
    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-1",
      currentWorkspaceId: null,
      now: () => Date.now(),
      agentStatus: new Map([[cwd, entry]]),
    });
    // A live heartbeat does not resurrect the hidden zero-session row.
    expect(data.workspaces.some((row) => row.path === path)).toBe(false);
    expect(data.workspaces.map((workspace) => workspace.displayName)).toEqual(["primary checkout"]);
  });

  it("leaves out a worktree whose directory is gone, even though Git still remembers it", async () => {
    const gone = join(root, "gone");
    await git(repo, ["worktree", "add", "-q", "-b", "feat/gone", gone]);
    await rm(gone, { recursive: true, force: true });

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-1",
      currentWorkspaceId: null,
      now: () => Date.now(),
    });

    expect(data.workspaces.some((workspace) => workspace.path.endsWith("gone"))).toBe(false);
    // Only the project's own checkout row is there, and it names its real branch: 'detached'
    // means a detached HEAD, not a branch we never read.
    expect(data.workspaces.map((workspace) => workspace.displayName)).toEqual(["primary checkout"]);
    const primary = data.workspaces[0];
    expect(primary?.isPrimaryCheckout).toBe(true);
    expect(primary?.branch).toBe("main");
  });
});
