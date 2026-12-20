import { defaultBranchRef } from "../git/default-branch.ts";
import { newId, shortId } from "../ids.ts";
import { identifiedPath, oddBranchName, resolveWorkspaceName } from "../naming/index.ts";
import { canonicalOddPath } from "../odd/index.ts";
import { provisionWorkspace, writeProvisionManifest } from "../provision/index.ts";
import { findOddOwner } from "../session/bind.ts";
import type { RepositoryRecord, WorkspaceId, WorkspaceRecord } from "../types.ts";
import {
  acquireLocks,
  canonicalPath,
  errorMessage,
  type LifecycleEnv,
  lifecycleEnv,
  pathExists,
  releaseAll,
  repoScope,
  resolveRecordRepository,
} from "./env.ts";
import { DestinationExistsError, LifecycleError } from "./errors.ts";
import { ensureSharedOdd } from "./odd-shared.ts";
import type { LifecycleContext } from "./types.ts";

/** Inputs of `createOrReuseOddWorkspace`: the lifecycle environment plus the ODD identity. */
export interface CreateOrReuseOddWorkspaceOptions extends LifecycleContext {
  repoPath: string;
  /** Repository-relative ODD path, `odd/tasks/<slug>.md`; validated before any Git call. */
  oddPath: string;
  /** ODD title when the caller already parsed it; the file name is used otherwise. */
  oddTitle?: string | null;
  /** ODD markdown being written; its first heading helps infer the conventional branch type. */
  oddContent?: string | null;
  /** Explicit id so a retried creation is idempotent, as in `createRootWorkspace`. */
  id?: WorkspaceId;
}

export interface CreateOrReuseOddWorkspaceResult {
  workspace: WorkspaceRecord;
  /** True only when this call created the workspace; a reused owner reports false. */
  created: boolean;
  /** True when the reused owner is archived or missing and waits for a restore. */
  needsRestore: boolean;
}

/**
 * Serialise same-process calls per repository before the repository lock is taken.
 *
 * The repository lock is a cross-process file lock whose wait spins synchronously, so two
 * simultaneous calls in this process would block the event loop instead of queueing. This
 * in-process queue lets the first call finish (under the repository lock) and the next one
 * observe the owner it created; across processes the repository lock alone serialises them.
 */
const inProcessQueues = new Map<string, Promise<void>>();

async function withInProcessQueue<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = inProcessQueues.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  const chained = previous.catch(() => undefined).then(() => current);
  inProcessQueues.set(key, chained);
  await previous.catch(() => undefined);
  try {
    return await run();
  } finally {
    release();
    if (inProcessQueues.get(key) === chained) inProcessQueues.delete(key);
  }
}

function needsRestore(workspace: WorkspaceRecord): boolean {
  return workspace.lifecycle === "archived" || workspace.lifecycle === "missing";
}

/** Slug of the ODD identity: from its title when given, else from the file stem. */
function oddSlug(oddPath: string, oddTitle: string | null | undefined): string {
  try {
    return resolveWorkspaceName({ odd: { path: oddPath, title: oddTitle ?? null } }).name;
  } catch {
    return resolveWorkspaceName({ odd: { path: oddPath, title: null } }).name;
  }
}

async function branchExists(env: LifecycleEnv, repoPath: string, branch: string): Promise<boolean> {
  const result = await env.git.runGit(
    repoPath,
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    { allowFailure: true },
  );
  return result.code === 0;
}

async function resolveBaseRevision(
  env: LifecycleEnv,
  repository: RepositoryRecord,
): Promise<string> {
  const ref = await defaultBranchRef(repository.primaryPath, env.config);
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
 * Create the root workspace for an ODD, or return the workspace that already owns it.
 *
 * The owner is resolved first and never duplicated: an archived or missing owner is
 * returned with `needsRestore` instead. A new workspace is named after the ODD from the
 * start — slug path and branch, `namingSource: "odd"`, manual-equivalent provenance so it
 * is `active` — born from the default branch rather than the primary checkout's current
 * branch or dirty state. Creation runs under the repository lock, persists its intent
 * before any mutating Git operation, and refuses a branch or path that already exists for
 * an unrelated reason before any registry row is written.
 */
export async function createOrReuseOddWorkspace(
  options: CreateOrReuseOddWorkspaceOptions,
): Promise<CreateOrReuseOddWorkspaceResult> {
  // Rejected before any Git call and before the repository is even resolved.
  const oddPath = canonicalOddPath(options.oddPath);
  const env = lifecycleEnv(options);
  const queueKey = `${env.lockDir}\0${await canonicalPath(options.repoPath)}`;
  return withInProcessQueue(queueKey, async () => {
    const repository = await resolveRecordRepository(env, options.repoPath);
    const locks = acquireLocks(env, null, repository.id);
    try {
      return await createOrReuseLocked(env, repository, options, oddPath);
    } finally {
      releaseAll(locks);
    }
  });
}

async function createOrReuseLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  options: CreateOrReuseOddWorkspaceOptions,
  oddPath: string,
): Promise<CreateOrReuseOddWorkspaceResult> {
  const owner = findOddOwner(env.registry, repository.id, oddPath);
  if (owner !== null) {
    return { workspace: owner, created: false, needsRestore: needsRestore(owner) };
  }

  const id = options.id ?? newId();
  const short = shortId(id);
  const started = env.now();
  const current = env.registry.workspaces.get(id);
  if (current !== null && current.creationState === "created") {
    throw new LifecycleError(
      `workspace ${id} already exists and does not own ${oddPath}: ${current.path}`,
    );
  }

  const slug = oddSlug(oddPath, options.oddTitle);
  // The workspace keeps the ODD slug as its name/path; only the branch is conventional.
  const branch = oddBranchName(slug, {
    title: options.oddTitle ?? null,
    markdown: options.oddContent ?? null,
    path: oddPath,
  });
  const path = current?.path ?? identifiedPath(repository.primaryPath, slug, short, env.config);

  // An unrelated existing path or branch fails closed here, before any row is written.
  const destinationAbsent = !(await pathExists(path));
  const claimedByOther = env.registry.workspaces
    .list({ repositoryId: repository.id })
    .some((workspace) => workspace.path === path && workspace.id !== current?.id);
  if (claimedByOther || !destinationAbsent) {
    if (current === null) throw new DestinationExistsError(path);
    if (claimedByOther) throw new DestinationExistsError(path);
    const adminDir = await env.git.adminDir(path);
    if (adminDir === null) throw new DestinationExistsError(path);
    const marker = await env.git.readIdentityMarker(adminDir);
    if (marker !== null && marker !== id) throw new DestinationExistsError(path);
  }
  if (current === null && (await branchExists(env, repository.primaryPath, branch))) {
    throw new LifecycleError(`branch already exists: ${branch}`);
  }

  const baseRevision = current?.baseRevision ?? (await resolveBaseRevision(env, repository));

  // Persist the intent (and open its journal entry) before the worktree is created.
  const journalId = env.registry.journal.start(repoScope(repository.id), "workspace_create", {
    workspaceId: id,
    path,
    branch,
    provenance: "manual",
    displayName: slug,
    baseRevision,
    oddPath,
  });
  if (current === null) {
    env.registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: "root",
      provenance: "manual",
      displayName: slug,
      namingSource: "odd",
      path,
      branch,
      baseRevision,
      lifecycle: "active",
    });
  }

  try {
    if (destinationAbsent) {
      await env.git.createWorktree({
        repoPath: repository.primaryPath,
        path,
        branch,
        startPoint: baseRevision,
      });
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
    // ODD workspaces are provisioned from the primary checkout before they are reported created.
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
    env.registry.workspaces.markCreated(id, {
      gitAdminDir: adminDir,
      branch,
      baseRevision,
      lifecycle: "active",
    });
    // ODD ownership is recorded only once the workspace exists, as `bindOdd` records it:
    // primary and active ODD, with the ODD-derived name already the creation name.
    let updated = env.registry.workspaces.setOdd(id, {
      primaryOdd: { path: oddPath, aliases: [] },
      activeOdd: oddPath,
    });
    if (updated.namingSource !== "odd" || updated.displayName !== slug) {
      updated = env.registry.workspaces.rename(id, slug, "odd");
    }
    // The completion payload keeps the branch and ODD association durable: completing
    // replaces the start payload, so branch and oddPath are recorded here as well.
    env.registry.journal.complete(journalId, { workspaceId: id, path, adminDir, branch, oddPath });
    env.debug.log("create", {
      workspace: id,
      repository: repository.id,
      kind: "root",
      path,
      branch,
      outcome: "created",
      durationMs: env.now() - started,
    });
    return { workspace: updated, created: true, needsRestore: false };
  } catch (error) {
    env.registry.workspaces.markFailed(id);
    env.registry.journal.fail(journalId, { workspaceId: id, path, error: errorMessage(error) });
    env.debug.log("create", {
      workspace: id,
      repository: repository.id,
      kind: "root",
      path,
      branch,
      outcome: "failed",
      durationMs: env.now() - started,
      reason: errorMessage(error),
    });
    if (error instanceof LifecycleError) throw error;
    const message = errorMessage(error);
    if (/already exists/i.test(message)) {
      throw new LifecycleError(`cannot create workspace for ${oddPath}: ${message}`);
    }
    throw error;
  }
}
