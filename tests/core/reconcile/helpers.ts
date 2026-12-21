import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type WorkspaceConfig } from "../../../lib/config.ts";
import {
  captureChangeset,
  captureSnapshot,
  createWorktree,
  resolveRepository,
} from "../../../lib/git/index.ts";
import type { ChangesetDescriptor } from "../../../lib/reconcile/index.ts";
import { openRegistry, type Registry } from "../../../lib/registry/index.ts";
import type { AgentRole } from "../../../lib/types.ts";
import { commitAll, git, readText, writeFileAt } from "../git/helpers.ts";

/** Narrow a nullable value or fail the test with a clear message. */
export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error(`expected a value, received ${String(value)}`);
  }
  return value;
}

export interface FixtureOptions {
  files?: Record<string, string | Buffer>;
  role?: AgentRole;
  config?: WorkspaceConfig;
}

export interface ReconcileFixture {
  /** Temporary directory that owns the repository, the worker worktree and the registry. */
  root: string;
  /** Primary checkout: the parent workspace. */
  repo: string;
  /** Detached worker worktree created from the base snapshot. */
  workerPath: string;
  stateDir: string;
  registryPath: string;
  registry: Registry;
  config: WorkspaceConfig;
  role: AgentRole;
  repositoryId: string;
  parentWorkspaceId: string;
  workerWorkspaceId: string;
  delegationId: string;
  integrationId: string;
  /** Parent HEAD at fork time. */
  baseRevision: string;
  /** Tree of the base snapshot (worker base B). */
  baseTreeHash: string;
  /** Commit wrapping the base snapshot. */
  baseCommit: string;
  git(args: string[]): Promise<string>;
  read(relativePath: string): Promise<string>;
  /** `git status --porcelain=v2` of the parent. */
  statusV2(): Promise<string>;
  /** Stage-0 entries of the parent index: path -> "mode hash". */
  indexEntries(): Promise<Map<string, string>>;
  /** Capture the delta against the base snapshot tree; role defaults to this handle's role. */
  capture(role?: AgentRole): Promise<ChangesetDescriptor>;
  /** Fork an additional worker worktree from the same base snapshot. */
  addWorker(label?: string): Promise<WorkerHandle>;
  close(): Promise<void>;
}

export interface WorkerHandle {
  path: string;
  workspaceId: string;
  delegationId: string;
  integrationId: string;
  /** Capture the delta against the base snapshot tree; role defaults to this handle's role. */
  capture(role?: AgentRole): Promise<ChangesetDescriptor>;
}

export function createHarness() {
  const fixtures: ReconcileFixture[] = [];
  const dirs = new Set<string>();

  return {
    async fixture(options: FixtureOptions = {}): Promise<ReconcileFixture> {
      const fixture = await makeFixture(options);
      fixtures.push(fixture);
      return fixture;
    },
    async tempDir(prefix = "pi-ws-reconcile-"): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), prefix));
      dirs.add(dir);
      return dir;
    },
    async cleanup(): Promise<void> {
      for (const fixture of fixtures.splice(0, fixtures.length)) {
        await fixture.close();
      }
      for (const dir of dirs) {
        await rm(dir, { recursive: true, force: true });
      }
      dirs.clear();
    },
  };
}

async function makeFixture(options: FixtureOptions): Promise<ReconcileFixture> {
  const root = await mkdtemp(join(tmpdir(), "pi-ws-reconcile-"));
  const repo = join(root, "repo");
  const workerPath = join(root, "worker");
  const stateDir = join(root, "state");
  const config = options.config ?? defaultConfig;
  const role = options.role ?? "worker";

  await git(root, ["init", "-q", "-b", "main", "repo"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);

  for (const [path, content] of Object.entries(options.files ?? {})) {
    await writeFileAt(repo, path, content);
  }
  const baseRevision = await commitAll(repo, "base");

  const snapshot = await captureSnapshot(repo, { snapshotId: "base-snapshot" });
  await createWorktree({
    repoPath: repo,
    path: workerPath,
    startPoint: snapshot.commitHash,
    detach: true,
  });

  const registryPath = join(stateDir, "registry.db");
  const registry = openRegistry(registryPath);
  const repository = await resolveRepository(repo);
  const repositoryRecord = registry.repositories.upsert({
    commonDir: repository.commonDir,
    primaryPath: repository.primaryPath,
  });

  const parent = registry.workspaces.createIntent({
    repositoryId: repositoryRecord.id,
    kind: "root",
    provenance: "manual",
    displayName: "root",
    path: repo,
    baseRevision,
  });
  registry.workspaces.markCreated(parent.id, { lifecycle: "active", baseRevision });

  const worker = registry.workspaces.createIntent({
    repositoryId: repositoryRecord.id,
    kind: "worker",
    provenance: "delegated",
    displayName: "worker",
    path: workerPath,
    parentWorkspaceId: parent.id,
    baseRevision,
  });
  registry.workspaces.markCreated(worker.id, { lifecycle: "active", baseRevision });

  const snapshotRecord = registry.snapshots.create({
    workspaceId: worker.id,
    treeHash: snapshot.treeHash,
    commitHash: snapshot.commitHash,
    headRevision: baseRevision,
  });

  const delegation = registry.delegations.create({
    role,
    parentWorkspaceId: parent.id,
    childWorkspaceId: worker.id,
    baseSnapshotId: snapshotRecord.id,
    executionStatus: "succeeded",
    integrationStatus: "pending",
    taskId: "task-1",
  });

  const integration = registry.integrations.create({
    workspaceId: worker.id,
    delegationId: delegation.id,
    status: "pending",
    sourceRevision: snapshot.commitHash,
    targetRevision: baseRevision,
  });

  let workerCount = 0;
  const addWorker = async (label?: string): Promise<WorkerHandle> => {
    workerCount += 1;
    const name = label ?? `worker-${workerCount}`;
    const path = join(root, name);
    await createWorktree({
      repoPath: repo,
      path,
      startPoint: snapshot.commitHash,
      detach: true,
    });
    const record = registry.workspaces.createIntent({
      repositoryId: repositoryRecord.id,
      kind: "worker",
      provenance: "delegated",
      displayName: name,
      path,
      parentWorkspaceId: parent.id,
      baseRevision,
    });
    registry.workspaces.markCreated(record.id, { lifecycle: "active", baseRevision });
    const workerDelegation = registry.delegations.create({
      role,
      parentWorkspaceId: parent.id,
      childWorkspaceId: record.id,
      executionStatus: "succeeded",
      integrationStatus: "pending",
    });
    const workerIntegration = registry.integrations.create({
      workspaceId: record.id,
      delegationId: workerDelegation.id,
      status: "pending",
      sourceRevision: snapshot.commitHash,
      targetRevision: baseRevision,
    });
    const handle: WorkerHandle = {
      path,
      workspaceId: record.id,
      delegationId: workerDelegation.id,
      integrationId: workerIntegration.id,
      async capture(captureRole: AgentRole = role) {
        const result = await captureChangeset(path, snapshot.treeHash, {
          changesetId: workerIntegration.id,
        });
        return {
          workspacePath: path,
          role: captureRole,
          baseTreeHash: snapshot.treeHash,
          resultTreeHash: result.resultTreeHash,
          baseRevision,
          changes: result.changes,
          snapshotId: snapshotRecord.id,
        };
      },
    };
    return handle;
  };

  const fixture: ReconcileFixture = {
    root,
    repo,
    workerPath,
    stateDir,
    registryPath,
    registry,
    config,
    role,
    repositoryId: repositoryRecord.id,
    parentWorkspaceId: parent.id,
    workerWorkspaceId: worker.id,
    delegationId: delegation.id,
    integrationId: integration.id,
    baseRevision,
    baseTreeHash: snapshot.treeHash,
    baseCommit: snapshot.commitHash,
    git: (args: string[]) => git(repo, args),
    read: (relativePath: string) => readText(repo, relativePath),
    async statusV2() {
      return (await git(repo, ["status", "--porcelain=v2"])).trimEnd();
    },
    async indexEntries() {
      const output = await git(repo, ["ls-files", "-s", "-z"]);
      const entries = new Map<string, string>();
      for (const record of output.split("\0")) {
        if (record.length === 0) continue;
        const tab = record.indexOf("\t");
        if (tab < 0) continue;
        const [mode, hash, stage] = record.slice(0, tab).split(" ");
        if (stage !== "0" || mode === undefined || hash === undefined) continue;
        entries.set(record.slice(tab + 1), `${mode} ${hash}`);
      }
      return entries;
    },
    async capture(captureRole: AgentRole = fixture.role) {
      const result = await captureChangeset(workerPath, snapshot.treeHash, {
        changesetId: integration.id,
      });
      return {
        workspacePath: workerPath,
        role: captureRole,
        baseTreeHash: snapshot.treeHash,
        resultTreeHash: result.resultTreeHash,
        baseRevision,
        changes: result.changes,
        snapshotId: snapshotRecord.id,
      };
    },
    addWorker,
    async close() {
      registry.close();
      await rm(root, { recursive: true, force: true });
    },
  };

  return fixture;
}
