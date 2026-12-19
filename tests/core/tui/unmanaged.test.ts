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
  it("lists a worktree created outside the registry, with its last commit as activity", async () => {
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

    const row = data.workspaces.find((workspace) => workspace.unmanaged === true);
    expect(row?.path).toContain("foreign");
    expect(row?.branch).toBe("feat/foreign");
    // Activity is the newest commit, never "never".
    expect(row?.lastActivityAt).toBeGreaterThan(0);
    expect(row?.lastActivityAt).toBeLessThanOrEqual(Date.now());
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
  });

  it("ignores the current session's own heartbeat for open, but another live entry opens the row (S1)", async () => {
    const path = join(root, "foreign-open");
    await git(repo, ["worktree", "add", "-q", "-b", "feat/foreign-open", path]);
    const cwd = realpathSync(path);
    const entry = (sessionId: string | null) => ({
      state: "working" as const,
      pid: null,
      cwd,
      taskTitle: null,
      sessionId,
      updatedAt: Date.now(),
    });
    const loadWith = (sessionId: string | null) =>
      loadManagerData({
        registry,
        repositoryId,
        sessionId: "s-1",
        currentWorkspaceId: null,
        now: () => Date.now(),
        agentStatus: new Map([[cwd, entry(sessionId)]]),
      });
    const own = await loadWith("s-1");
    expect(own.workspaces.find((row) => row.path === path)?.open).toBe(false);
    const foreign = await loadWith("someone-else");
    expect(foreign.workspaces.find((row) => row.path === path)?.open).toBe(true);
    const anonymous = await loadWith(null);
    expect(anonymous.workspaces.find((row) => row.path === path)?.open).toBe(true);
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
