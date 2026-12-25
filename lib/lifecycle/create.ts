import { readdir, readFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { captureSnapshot } from "../git/index.ts";
import { newId, shortId } from "../ids.ts";
import {
  childPath,
  identifiedPath,
  resolveWorkspaceName,
  sanitizeBranchName,
  slugify,
} from "../naming/index.ts";
import { provisionWorkspace, writeProvisionManifest } from "../provision/index.ts";
import { canonicalizeAbsoluteAsync } from "../shared/paths.ts";
import type {
  Lifecycle,
  Provenance,
  RepositoryRecord,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import { isActiveChild } from "./blockers.ts";
import {
  acquireLocks,
  errorMessage,
  headRevision,
  type LifecycleEnv,
  lifecycleEnv,
  pathExists,
  releaseAll,
  repoScope,
  requireRepository,
  requireWorkspace,
  resolveRecordRepository,
  workspaceScope,
} from "./env.ts";
import { ChildWorkspaceLimitError, DestinationExistsError, LifecycleError } from "./errors.ts";
import { ensureSharedOdd } from "./odd-shared.ts";
import type { ChildWorkspaceOptions, RootWorkspaceOptions } from "./types.ts";

type DestinationState = "absent" | "own" | "occupied";

/** The configured child concurrency bound of one parent, read as child creation enforces it. */
export interface ChildCapacity {
  /** Child workspaces of the parent that still hold an active attempt. */
  readonly active: number;
  /** Further children the caller would create before asking again. */
  readonly pending: number;
  /** `retention.maxConcurrentChildren`. */
  readonly limit: number;
  /** Whether one more child of this parent would exceed the bound. */
  readonly exceeded: boolean;
}

/**
 * Count the children the configured bound counts, for a parent as it is now plus `pending`
 * children the caller would still create. This is the one rule child creation enforces: a new
 * child is refused once the count reaches `retention.maxConcurrentChildren`.
 *
 * `parentWorkspaceId` is null for a worktree that has no registry row yet, which cannot hold a
 * managed child. Nothing is created here.
 */
export function childCapacity(
  env: LifecycleEnv,
  parentWorkspaceId: WorkspaceId | null,
  pending = 0,
): ChildCapacity {
  const active =
    parentWorkspaceId === null
      ? 0
      : env.registry.workspaces.list({ parentWorkspaceId }).filter(isActiveChild).length;
  const limit = env.config.retention.maxConcurrentChildren;
  return { active, pending, limit, exceeded: active + pending >= limit };
}

async function findOwnAdminDir(
  env: LifecycleEnv,
  repoPath: string,
  path: string,
  ownerToken: string | null = null,
  branch: string | null = null,
): Promise<string | null> {
  const result = await env.git.runGit(repoPath, ["rev-parse", "--git-common-dir"], {
    allowFailure: true,
  });
  if (result.code !== 0) return null;
  const common = result.stdout.trim();
  if (common === "") return null;
  const commonDir = isAbsolute(common) ? common : resolve(repoPath, common);
  const worktreesDir = join(commonDir, "worktrees");
  const entries = await readdir(worktreesDir, { withFileTypes: true }).catch(() => null);
  if (entries === null) return null;
  const target = await canonicalizeAbsoluteAsync(path);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const adminDir = join(worktreesDir, entry.name);
    let pointed: string;
    try {
      const raw = (await readFile(join(adminDir, "gitdir"), "utf8")).trim();
      // Git may store this pointer relative to the admin directory (`worktree.useRelativePaths`).
      pointed = dirname(isAbsolute(raw) ? raw : resolve(adminDir, raw));
    } catch {
      continue;
    }
    // Owns only when its `gitdir` file points at `path`, so removing it never touches
    // an unrelated registration. A token-checked attempt requires the token written by
    // createWorktree; the branch check is the fallback for callers without a token.
    if (pointed !== path && (await canonicalizeAbsoluteAsync(pointed)) !== target) continue;
    if (ownerToken !== null) {
      const token = await readFile(join(adminDir, "pi-owner-token"), "utf8").catch(() => null);
      if (token === null || token.trim() !== ownerToken) continue;
    } else if (branch !== null) {
      const head = await readFile(join(adminDir, "HEAD"), "utf8").catch(() => "");
      if (head.trim() !== `ref: refs/heads/${branch}`) continue;
    }
    return adminDir;
  }
  return null;
}

/** Whether this attempt's worktree registration (or leftover detached directory) exists at `path`. */
async function attemptOwnsWorktree(
  env: LifecycleEnv,
  repoPath: string,
  path: string,
  ownerToken: string | null = null,
  branch: string | null = null,
): Promise<string | null> {
  const adminDir = await findOwnAdminDir(env, repoPath, path, ownerToken, branch).catch(() => null);
  if (adminDir !== null) return adminDir;
  // A token-checked attempt never falls back to path heuristics: a competing writer's
  // registration cannot carry its token.
  if (ownerToken !== null) return null;
  try {
    const listed = await env.git.listWorktrees(repoPath);
    const target = await canonicalizeAbsoluteAsync(path);
    const match = listed.find((entry) => entry.path === path || entry.path === target);
    if (match !== undefined) {
      return (branch === null ? match.detached : match.branch === branch) ? "" : null;
    }
  } catch {
    // Fall through to the directory check.
  }
  // Without a verified registration, only a detached child attempt owns a leftover directory;
  // a branch-owned attempt must not claim a directory another writer just created.
  if (branch !== null) return null;
  return (await pathExists(path)) ? "" : null;
}

/**
 * Best-effort removal of the worktree (and branch) a failed creation left behind.
 *
 * Runs before the workspace is marked `failed`, so a failed record never owns a live worktree
 * or branch. `createdByAttempt` is latched before `createWorktree` is called, so a creation
 * that throws after Git already added the worktree is still cleaned up; ownership is then
 * verified from the registration itself, and when this attempt created nothing the cleanup is
 * a no-op and a same-named pre-existing branch survives. A vanished directory loses only its
 * own admin directory (never a broad `git worktree prune`, which would delete unrelated
 * missing-worktree registrations). Every error is swallowed: cleanup must never mask the
 * original creation error.
 */
export async function cleanupFailedCreation(
  env: LifecycleEnv,
  repoPath: string,
  path: string,
  branch: string | null,
  createdByAttempt = true,
  ownerToken: string | null = null,
): Promise<void> {
  if (!createdByAttempt) return;
  const adminDir = await attemptOwnsWorktree(env, repoPath, path, ownerToken, branch).catch(
    () => null,
  );
  if (adminDir === null) return;
  try {
    await env.git.removeWorktree(repoPath, path, { force: true });
  } catch {
    // The directory may already be gone; remove only this attempt's admin directory.
    const ownAdminDir =
      adminDir !== ""
        ? adminDir
        : await findOwnAdminDir(env, repoPath, path, ownerToken, branch).catch(() => null);
    if (ownAdminDir !== null) {
      await rm(ownAdminDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (branch !== null) {
    try {
      await env.git.runGit(repoPath, ["branch", "-D", branch], { allowFailure: true });
    } catch {
      // Best-effort only; the original creation error is what the caller reports.
    }
  }
}

/**
 * Create a persistent root workspace.
 *
 * The creation intent is persisted before any mutating Git operation, so an interrupted
 * creation is recoverable. The base is only read (`rev-parse`): no fetch, rebase or merge is
 * ever performed. Manual creation is durable immediately and requires a manual name; nothing is
 * named provisionally. A failure after the worktree was added removes that worktree and its
 * branch (best-effort) before the workspace is marked `failed`.
 */
export async function createRootWorkspace(options: RootWorkspaceOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const repository = await resolveRecordRepository(env, options.repoPath);
  const locks = acquireLocks(env, null, repository.id);
  try {
    return await createRootLocked(env, repository, options);
  } finally {
    releaseAll(locks);
  }
}

async function createRootLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  options: RootWorkspaceOptions,
): Promise<WorkspaceRecord> {
  const id = options.id ?? newId();
  const short = shortId(id);
  const started = env.now();
  const current = env.registry.workspaces.get(id);
  if (current !== null && current.creationState === "created") return current;

  const provenance: Provenance = options.provenance ?? "manual";
  if (options.name == null || options.name.trim() === "") {
    throw new LifecycleError(
      "createRootWorkspace requires a manual name; ODD workspaces are created by createOrReuseOddWorkspace",
    );
  }
  const displayName = resolveWorkspaceName({ manualName: options.name }).name;
  const namingSource = "manual" as const;
  const lifecycle: Lifecycle = "active";
  const slug = slugify(displayName) || "workspace";
  const path = current?.path ?? identifiedPath(repository.primaryPath, slug, short, env.config);
  const branch = current?.branch ?? sanitizeBranchName(`${slug}-${short}`);

  const destination = await destinationState(env, repository, current, path);
  if (destination === "occupied") throw new DestinationExistsError(path);

  const baseRevision =
    current?.baseRevision ?? (await resolveBaseRevision(env, repository, options.base ?? null));

  // Persist the intent (and open its journal entry) before the worktree is created.
  const journalId = env.registry.journal.start(repoScope(repository.id), "workspace_create", {
    workspaceId: id,
    path,
    branch,
    provenance,
    displayName,
    baseRevision,
  });
  if (current === null) {
    env.registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: "root",
      provenance,
      displayName,
      namingSource,
      path,
      branch,
      baseRevision,
      lifecycle,
    });
  }

  let worktreeCreated = destination === "own";
  try {
    if (destination === "absent") {
      // Latch before the call: a create that adds the worktree and then throws
      // must still be cleaned up (cleanup verifies ownership before acting).
      worktreeCreated = true;
      try {
        await env.git.createWorktree({
          repoPath: repository.primaryPath,
          path,
          branch,
          startPoint: baseRevision,
          ownerToken: id,
        });
      } catch (error) {
        const ownAdminDir = await attemptOwnsWorktree(
          env,
          repository.primaryPath,
          path,
          id,
          branch,
        ).catch(() => null);
        if (ownAdminDir === null && (await pathExists(path)))
          throw new DestinationExistsError(path);
        throw error;
      }
    }
    const adminDir = await env.git.adminDir(path);
    if (adminDir === null) {
      throw new LifecycleError(`the created worktree has no administrative directory: ${path}`);
    }
    const marker = await env.git.readIdentityMarker(adminDir);
    if (marker !== null && marker !== id) {
      throw new DestinationExistsError(`${path} belongs to workspace ${marker}`);
    }
    await env.git.writeIdentityMarker(adminDir, id);
    // Root workspaces are provisioned from the primary checkout before they are reported
    // created: allowlisted local files and dependency reuse are ready for the first agent.
    const provisioned = await provisionWorkspace({
      sourcePath: repository.primaryPath,
      workspacePath: path,
      allowlist: env.config.provisioning.allowlist,
      dependencyDirs: env.config.provisioning.dependencyDirs,
      nodeModules: env.config.provisioning.nodeModules,
    });
    await writeProvisionManifest(adminDir, provisioned.manifest, repository.primaryPath);
    // Unversioned `odd/` is shared from the primary checkout (real `odd/` dir plus an
    // `odd/tasks` symlink, hidden via the local exclude); versioned `odd/` is untouched.
    await ensureSharedOdd({
      primaryPath: repository.primaryPath,
      workspacePath: path,
      baseRevision,
      runGit: env.git.runGit,
    });
    const created = env.registry.workspaces.markCreated(id, {
      gitAdminDir: adminDir,
      branch,
      baseRevision,
      lifecycle,
    });
    env.registry.journal.complete(journalId, { workspaceId: id, path, adminDir });
    env.debug.log("create", {
      workspace: created.id,
      repository: repository.id,
      kind: created.kind,
      path: created.path,
      branch: created.branch,
      outcome: "created",
      durationMs: env.now() - started,
    });
    return created;
  } catch (error) {
    // `occupied` destinations already threw above, so this attempt owns the destination.
    await cleanupFailedCreation(env, repository.primaryPath, path, branch, worktreeCreated, id);
    env.registry.workspaces.markFailed(id);
    env.registry.journal.fail(journalId, { workspaceId: id, path, error: errorMessage(error) });
    env.debug.log("create", {
      workspace: id,
      repository: repository.id,
      kind: "root",
      path,
      outcome: "failed",
      durationMs: env.now() - started,
      reason: errorMessage(error),
    });
    throw error;
  }
}

async function destinationState(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  current: WorkspaceRecord | null,
  path: string,
): Promise<DestinationState> {
  const claimedByOther = env.registry.workspaces
    .list({ repositoryId: repository.id })
    .some((workspace) => workspace.path === path && workspace.id !== current?.id);
  if (claimedByOther) return "occupied";
  if (!(await pathExists(path))) return "absent";
  if (current === null) return "occupied";
  const adminDir = await env.git.adminDir(path);
  if (adminDir === null) return "occupied";
  const marker = await env.git.readIdentityMarker(adminDir);
  return marker === null || marker === current.id ? "own" : "occupied";
}

async function resolveBaseRevision(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  explicit: string | null,
): Promise<string> {
  const ref = explicit ?? env.config.naming.baseRef ?? "HEAD";
  const result = await env.git.runGit(
    repository.primaryPath,
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { allowFailure: true },
  );
  const revision = result.stdout.trim();
  if (result.code !== 0 || revision === "") {
    throw new LifecycleError(`base ref not found: ${ref}`);
  }
  return revision;
}

/**
 * Create a temporary child workspace of one delegation attempt. Explore runs without a child
 * workspace; worker and verify get a detached worktree under the configured child root, based on
 * the parent's snapshot and provisioned like a root workspace. Creation is refused while the
 * configured concurrency bound is already reached.
 */
export async function createChildWorkspace(
  options: ChildWorkspaceOptions,
): Promise<WorkspaceRecord | null> {
  const role = options.role;
  if (role === "explore") return null;
  if (role !== "worker" && role !== "verify") {
    throw new LifecycleError(`role ${role} has no isolated child workspace`);
  }

  const env = lifecycleEnv(options);
  const parent = requireWorkspace(env, options.parentWorkspaceId);
  const repository = requireRepository(env, parent.repositoryId);
  const delegation = env.registry.delegations.get(options.delegationId);
  if (delegation === null) {
    throw new LifecycleError(`delegation not found: ${options.delegationId}`);
  }
  if (delegation.parentWorkspaceId !== parent.id) {
    throw new LifecycleError(
      `delegation ${delegation.id} does not belong to workspace ${parent.id}`,
    );
  }
  if (delegation.role !== role) {
    throw new LifecycleError(
      `delegation ${delegation.id} has role ${delegation.role}, not ${role}`,
    );
  }

  const locks = acquireLocks(env, parent.id, repository.id);
  try {
    return await createChildLocked(env, repository, parent, options, role);
  } finally {
    releaseAll(locks);
  }
}

async function createChildLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  parent: WorkspaceRecord,
  options: ChildWorkspaceOptions,
  role: "worker" | "verify",
): Promise<WorkspaceRecord> {
  const id = options.id ?? newId();
  const short = shortId(id);
  const started = env.now();
  const current = env.registry.workspaces.get(id);
  if (current !== null && current.creationState === "created") {
    if (current.parentWorkspaceId !== parent.id) {
      throw new LifecycleError(`workspace ${id} belongs to another parent workspace`);
    }
    return current;
  }

  const capacity = childCapacity(env, parent.id);
  if (capacity.exceeded) throw new ChildWorkspaceLimitError(capacity.limit, capacity.active);

  const path = current?.path ?? childPath(repository.primaryPath, short, env.config);
  const displayName = `${parent.displayName}--${role}`;

  const journalId = env.registry.journal.start(
    workspaceScope(parent.id),
    "workspace_child_create",
    { workspaceId: id, path, role },
  );
  if (current === null) {
    env.registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: role,
      provenance: "delegated",
      displayName,
      namingSource: parent.primaryOdd !== null || parent.activeOdd !== null ? "odd" : "manual",
      path,
      branch: null,
      // The snapshot commit is only known after the capture below; it is recorded on completion.
      baseRevision: null,
      parentWorkspaceId: parent.id,
      lifecycle: "provisional",
    });
  }

  let worktreeCreated = false;
  try {
    const baseRevision = await resolveChildBaseRevision(env, parent, id, path, current);
    worktreeCreated = await pathExists(path);
    if (!worktreeCreated) {
      worktreeCreated = true;
      await env.git.createWorktree({
        repoPath: repository.primaryPath,
        path,
        detach: true,
        startPoint: baseRevision,
        ownerToken: id,
      });
    }
    const adminDir = await env.git.adminDir(path);
    if (adminDir === null) {
      throw new LifecycleError(
        `the created child worktree has no administrative directory: ${path}`,
      );
    }
    await env.git.writeIdentityMarker(adminDir, id);
    // Tracked and eligible untracked source is already in the snapshot, so provisioning adds only
    // the allowlisted local files and the dependencies; `materialize` is deliberately not passed.
    const provisioned = await provisionWorkspace({
      sourcePath: parent.path,
      workspacePath: path,
      allowlist: env.config.provisioning.allowlist,
      dependencyDirs: env.config.provisioning.dependencyDirs,
      nodeModules: env.config.provisioning.nodeModules,
    });
    await writeProvisionManifest(adminDir, provisioned.manifest, parent.path);
    const created = env.registry.workspaces.markCreated(id, {
      gitAdminDir: adminDir,
      branch: null,
      baseRevision,
      lifecycle: "provisional",
    });
    env.registry.delegations.attachChild(options.delegationId, id);
    env.registry.journal.complete(journalId, { workspaceId: id, path, adminDir });
    env.debug.log("create", {
      workspace: created.id,
      repository: repository.id,
      kind: created.kind,
      path: created.path,
      branch: created.branch,
      outcome: "created",
      durationMs: env.now() - started,
    });
    return created;
  } catch (error) {
    // Detached children have no branch of their own; a retried record may carry one.
    await cleanupFailedCreation(
      env,
      repository.primaryPath,
      path,
      current?.branch ?? null,
      worktreeCreated,
      id,
    );
    env.registry.workspaces.markFailed(id);
    env.registry.journal.fail(journalId, { workspaceId: id, path, error: errorMessage(error) });
    env.debug.log("create", {
      workspace: id,
      repository: repository.id,
      kind: role,
      path,
      outcome: "failed",
      durationMs: env.now() - started,
      reason: errorMessage(error),
    });
    throw error;
  }
}

/**
 * Resolve the base the child is born from: the parent's snapshot (uncommitted work included),
 * pinned on a private ref for as long as the child exists. The parent lock of the caller is the
 * safe boundary of the capture, so no other lifecycle operation mutates the parent meanwhile.
 *
 * A retried creation reuses the recorded base; an interrupted one whose record lost it is pinned
 * to the revision its worktree already has.
 */
async function resolveChildBaseRevision(
  env: LifecycleEnv,
  parent: WorkspaceRecord,
  id: string,
  path: string,
  current: WorkspaceRecord | null,
): Promise<string> {
  if (current !== null && current.baseRevision !== null) return current.baseRevision;
  if (await pathExists(path)) {
    const revision = await headRevision(env.git, path);
    if (revision !== null) return revision;
    throw new LifecycleError(`the interrupted child worktree has no revision: ${path}`);
  }
  if (!(await pathExists(parent.path))) {
    throw new LifecycleError(`cannot snapshot the parent workspace: ${parent.path} does not exist`);
  }
  const snapshot = await captureSnapshot(parent.path, { snapshotId: id });
  return snapshot.commitHash;
}
