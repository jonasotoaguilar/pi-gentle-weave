import { basename } from "node:path";
import type { WorktreeInfo } from "../git/index.ts";
import { newId } from "../ids.ts";
import { slugify } from "../naming/index.ts";
import type { RepositoryRecord, WorkspaceRecord } from "../types.ts";
import {
  acquireLocks,
  canonicalPath,
  errorMessage,
  type LifecycleEnv,
  lifecycleEnv,
  pathExists,
  releaseAll,
  repoScope,
  requireRepository,
  resolveRecordRepository,
} from "./env.ts";
import { AdoptionRefusedError } from "./errors.ts";
import { gitOps } from "./gitops.ts";
import { ensureSharedOdd } from "./odd-shared.ts";
import { reopenPresentWorkspace } from "./restore.ts";
import { applyPendingMovesLocked } from "./transitions.ts";
import type {
  AdoptOptions,
  ExternalWorktree,
  ExternalWorktreeOptions,
  PendingMoveConfirmation,
  ReconcileOptions,
  ReconcileResult,
} from "./types.ts";

/**
 * Reconcile the registry with the worktrees Git actually reports.
 *
 * Nothing is adopted automatically: missing directories are marked, interrupted creations are
 * finished idempotently, externally moved worktrees are recorded as pending user confirmation and
 * every unmanaged checkout is reported separately. No unmanaged checkout is renamed or removed.
 */
export type ReconcileOutcome = ReconcileResult & {
  /** Closed/missing workspaces whose worktree path reappeared and was re-activated. */
  reopened: WorkspaceRecord[];
};

export async function reconcileOnStartup(options: ReconcileOptions): Promise<ReconcileOutcome> {
  const env = lifecycleEnv(options);
  const repository = await resolveRecordRepository(env, options.repoPath);
  const locks = acquireLocks(env, null, repository.id);
  try {
    return await reconcileLocked(env, repository);
  } finally {
    releaseAll(locks);
  }
}

async function reconcileLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
): Promise<ReconcileOutcome> {
  const journalId = env.registry.journal.start(repoScope(repository.id), "workspace_reconcile", {});
  const worktrees = await env.git.listWorktrees(repository.primaryPath);
  const workspaces = env.registry.workspaces.list({ repositoryId: repository.id });
  const result: ReconcileOutcome = {
    repositoryId: repository.id,
    finished: [],
    failed: [],
    missing: [],
    moved: [],
    external: [],
    relocations: [],
    reopened: [],
  };

  for (const workspace of workspaces) {
    const workspacePath = await canonicalPath(workspace.path);
    const entry = worktrees.find(
      (candidate) => candidate.path === workspacePath || candidate.path === workspace.path,
    );
    const present = entry !== undefined && (await pathExists(workspace.path));

    // A closed or missing workspace whose exact path holds a worktree again is re-activated
    // automatically; clearing close needs no manual restore step.
    if (
      workspace.creationState === "created" &&
      (workspace.closed || workspace.lifecycle === "missing") &&
      present &&
      entry !== undefined
    ) {
      const reopened = await reopenPresentWorkspace({ env, workspace, entry });
      if (reopened !== null) {
        result.reopened.push(reopened);
        continue;
      }
    }
    if (workspace.lifecycle === "archived") continue;

    if (workspace.creationState === "intent") {
      if (entry === undefined || !present) {
        result.failed.push(env.registry.workspaces.markFailed(workspace.id));
        continue;
      }
      const finished = await finishInterruptedCreation(env, workspace, entry);
      result.finished.push(finished ?? env.registry.workspaces.markFailed(workspace.id));
      continue;
    }

    if (present && entry !== undefined) {
      // A created workspace whose marker was lost is repaired, never re-identified.
      if (entry.adminDir !== null) {
        const marker = await env.git.readIdentityMarker(entry.adminDir);
        if (marker === null) await env.git.writeIdentityMarker(entry.adminDir, workspace.id);
      }
      // Best-effort shared-odd repair for a present worktree: an existing correct link
      // is a no-op and versioned layouts are untouched; a foreign entry fails closed
      // at creation, so here it is left exactly as found instead of breaking startup.
      if (workspace.kind === "root") {
        await ensureSharedOdd({
          primaryPath: repository.primaryPath,
          workspacePath: workspace.path,
          baseRevision: workspace.baseRevision ?? entry.head ?? undefined,
          runGit: env.git.runGit,
        }).catch(() => undefined);
      }
      continue;
    }

    const movedEntry = findMovedWorktree(worktrees, workspace);
    if (movedEntry !== null) {
      const confirmation: PendingMoveConfirmation = {
        workspaceId: workspace.id,
        fromPath: workspace.path,
        toPath: movedEntry.path,
        adminDir: workspace.gitAdminDir,
      };
      recordPendingMoveConfirmation(env, repository, confirmation);
      result.moved.push(confirmation);
      continue;
    }

    result.missing.push(env.registry.workspaces.setLifecycle(workspace.id, "missing"));
  }

  // Recorded relocations are applied only now, at this safe boundary, and only when their
  // prerequisites hold; the rest keep their pending move for the next boundary.
  const moves = await applyPendingMovesLocked(env, repository);
  result.relocations = moves.applied;

  result.external = await unmanagedWorktrees(
    { registry: env.registry, git: env.git },
    repository,
    // A move invalidates the listing captured before it, so the external set is re-read.
    moves.applied.length === 0 ? worktrees : undefined,
  );

  env.registry.journal.complete(journalId, {
    finished: result.finished.length,
    failed: result.failed.length,
    missing: result.missing.length,
    moved: result.moved.length,
    external: result.external.length,
    relocations: result.relocations.length,
    reopened: result.reopened.length,
  });
  return result;
}

async function finishInterruptedCreation(
  env: LifecycleEnv,
  workspace: WorkspaceRecord,
  entry: WorktreeInfo,
): Promise<WorkspaceRecord | null> {
  if (entry.adminDir === null) return null;
  const marker = await env.git.readIdentityMarker(entry.adminDir);
  if (marker !== null && marker !== workspace.id) return null;
  await env.git.writeIdentityMarker(entry.adminDir, workspace.id);
  // Creation was interrupted before (or without) the shared-odd step: finish it now
  // from the workspace's recorded base, exactly as creation would have.
  if (workspace.kind === "root") {
    const repository = requireRepository(env, workspace.repositoryId);
    await ensureSharedOdd({
      primaryPath: repository.primaryPath,
      workspacePath: workspace.path,
      baseRevision: workspace.baseRevision ?? entry.head ?? undefined,
      runGit: env.git.runGit,
    });
  }
  return env.registry.workspaces.markCreated(workspace.id, {
    gitAdminDir: entry.adminDir,
    branch: entry.branch ?? workspace.branch,
    baseRevision: workspace.baseRevision ?? entry.head,
    // Preserve the intent's recorded lifecycle: roots are `active`, children and legacy
    // interrupted rows keep the `provisional` they were recorded with.
    lifecycle: workspace.lifecycle,
  });
}

function findMovedWorktree(
  worktrees: WorktreeInfo[],
  workspace: WorkspaceRecord,
): WorktreeInfo | null {
  if (workspace.gitAdminDir === null) return null;
  const adminDir = workspace.gitAdminDir;
  const match = worktrees.find(
    (entry) => entry.adminDir !== null && entry.adminDir === adminDir && !entry.bare,
  );
  return match ?? null;
}

function recordPendingMoveConfirmation(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  confirmation: PendingMoveConfirmation,
): number {
  const scope = repoScope(repository.id);
  for (const entry of env.registry.journal.list({
    scope,
    operation: "workspace_external_move",
    state: "started",
  })) {
    const payload = entry.payload as { workspaceId?: unknown; toPath?: unknown } | null;
    if (
      payload?.workspaceId === confirmation.workspaceId &&
      payload.toPath === confirmation.toPath
    ) {
      return entry.id;
    }
  }
  return env.registry.journal.start(scope, "workspace_external_move", {
    workspaceId: confirmation.workspaceId,
    fromPath: confirmation.fromPath,
    toPath: confirmation.toPath,
  });
}

async function unmanagedWorktrees(
  deps: { registry: LifecycleEnv["registry"]; git: LifecycleEnv["git"] },
  repository: RepositoryRecord,
  knownWorktrees?: WorktreeInfo[],
): Promise<ExternalWorktree[]> {
  const worktrees = knownWorktrees ?? (await deps.git.listWorktrees(repository.primaryPath));
  const workspaces = deps.registry.workspaces.list({ repositoryId: repository.id });
  const primaryPath = await canonicalPath(repository.primaryPath);
  const managedPaths = new Set<string>();
  const managedAdmins = new Set<string>();
  for (const workspace of workspaces) {
    managedPaths.add(workspace.path);
    managedPaths.add(await canonicalPath(workspace.path));
    if (workspace.gitAdminDir !== null) managedAdmins.add(workspace.gitAdminDir);
  }

  return worktrees
    .filter((entry) => !entry.bare && entry.path !== primaryPath)
    .filter((entry) => !managedPaths.has(entry.path))
    .filter((entry) => entry.adminDir === null || !managedAdmins.has(entry.adminDir))
    .map((entry) => ({
      repositoryId: repository.id,
      provenance: "external" as const,
      path: entry.path,
      adminDir: entry.adminDir,
      branch: entry.branch,
      head: entry.head,
      detached: entry.detached,
    }));
}

/** Unmanaged worktrees of a repository, listed separately from managed workspaces. */
export async function externalWorktrees(
  options: ExternalWorktreeOptions,
): Promise<ExternalWorktree[]> {
  const git = gitOps(options.git);
  const info = await git.resolveRepository(options.repoPath);
  const repository = options.registry.repositories.upsert({
    commonDir: info.commonDir,
    primaryPath: info.primaryPath,
  });
  return unmanagedWorktrees({ registry: options.registry, git }, repository);
}

/**
 * Adopt an unmanaged worktree explicitly. The path must be a worktree of this repository, cannot
 * be the primary checkout, and its identity marker (when present) must not belong to a workspace
 * that is already registered.
 */
export async function adoptExternalWorktree(options: AdoptOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const repository = await resolveRecordRepository(env, options.repoPath);
  const locks = acquireLocks(env, null, repository.id);
  try {
    return await adoptLocked(env, repository, options.path, options.provenance ?? "external");
  } finally {
    releaseAll(locks);
  }
}

async function adoptLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  path: string,
  provenance: AdoptOptions["provenance"] & string,
): Promise<WorkspaceRecord> {
  const target = await canonicalPath(path);
  const worktrees = await env.git.listWorktrees(repository.primaryPath);
  const entry = worktrees.find((candidate) => candidate.path === target || candidate.path === path);
  if (entry === undefined) {
    throw new AdoptionRefusedError(target, "it is not a worktree of this repository");
  }
  const primaryPath = await canonicalPath(repository.primaryPath);
  if (entry.path === primaryPath || target === primaryPath) {
    throw new AdoptionRefusedError(entry.path, "the primary checkout is protected");
  }

  const managed = env.registry.workspaces
    .list({ repositoryId: repository.id })
    .find(
      (workspace) =>
        workspace.path === entry.path ||
        (workspace.gitAdminDir !== null && workspace.gitAdminDir === entry.adminDir),
    );
  if (managed !== undefined) {
    throw new AdoptionRefusedError(entry.path, `it is already managed as ${managed.id}`);
  }
  if (entry.adminDir === null) {
    throw new AdoptionRefusedError(entry.path, "its administrative directory is unavailable");
  }

  const marker = await env.git.readIdentityMarker(entry.adminDir);
  let id = newId();
  if (marker !== null) {
    if (env.registry.workspaces.get(marker) !== null) {
      throw new AdoptionRefusedError(
        entry.path,
        `its identity marker belongs to workspace ${marker}`,
      );
    }
    id = marker;
  }

  const derived = slugify(basename(entry.path));
  const displayName = derived === "" ? "workspace" : derived;
  const namingSource = "manual";

  const journalId = env.registry.journal.start(repoScope(repository.id), "workspace_adopt", {
    path: entry.path,
  });
  try {
    env.registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: "root",
      provenance,
      displayName,
      namingSource,
      path: entry.path,
      branch: entry.branch,
      baseRevision: entry.head,
      lifecycle: "active",
    });
    await env.git.writeIdentityMarker(entry.adminDir, id);
    const adopted = env.registry.workspaces.markCreated(id, {
      gitAdminDir: entry.adminDir,
      branch: entry.branch,
      baseRevision: entry.head,
      lifecycle: "active",
    });
    env.registry.journal.complete(journalId, { workspaceId: id, path: entry.path });
    return adopted;
  } catch (error) {
    env.registry.journal.fail(journalId, { path: entry.path, error: errorMessage(error) });
    throw error;
  }
}
