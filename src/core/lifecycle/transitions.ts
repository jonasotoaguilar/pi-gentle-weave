import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolveWorkspaceName } from "../naming/index.ts";
import type { Lifecycle, RepositoryRecord, WorkspaceRecord } from "../types.ts";
import { structuralBlockers } from "./blockers.ts";
import {
  acquireLocks,
  canonicalPath,
  errorMessage,
  type LifecycleEnv,
  lifecycleEnv,
  pathExists,
  releaseAll,
  requireRepository,
  requireWorkspace,
  workspaceScope,
} from "./env.ts";
import { LifecycleError, WorkspaceBlockedError } from "./errors.ts";
import type {
  RelocateOptions,
  RelocationResult,
  RenameOptions,
  WorkspaceOptions,
} from "./types.ts";

/** Suspend a managed root workspace: files, sessions, branch and identity are preserved. */
export async function suspendWorkspace(options: WorkspaceOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  if (workspace.kind !== "root") {
    throw new LifecycleError(`only root workspaces can be suspended: ${workspace.id}`);
  }
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    if (workspace.lifecycle === "suspended") return workspace;
    if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
      throw new LifecycleError(
        `cannot suspend a ${workspace.lifecycle} workspace: ${workspace.id}`,
      );
    }
    const blockers = structuralBlockers(env, workspace);
    if (blockers.length > 0) throw new WorkspaceBlockedError(workspace.id, blockers);
    const journalId = env.registry.journal.start(
      workspaceScope(workspace.id),
      "workspace_suspend",
      {
        workspaceId: workspace.id,
      },
    );
    const suspended = env.registry.workspaces.setLifecycle(workspace.id, "suspended");
    env.registry.journal.complete(journalId, { lifecycle: "suspended" });
    return suspended;
  } finally {
    releaseAll(locks);
  }
}

/** Reactivate a suspended workspace, restoring the lifecycle its provenance implies. */
export async function resumeWorkspace(options: WorkspaceOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    if (workspace.lifecycle === "active" || workspace.lifecycle === "provisional") return workspace;
    if (workspace.lifecycle !== "suspended") {
      throw new LifecycleError(`cannot resume a ${workspace.lifecycle} workspace: ${workspace.id}`);
    }
    const journalId = env.registry.journal.start(workspaceScope(workspace.id), "workspace_resume", {
      workspaceId: workspace.id,
    });
    const resumed = env.registry.workspaces.setLifecycle(workspace.id, resumedLifecycle(workspace));
    env.registry.journal.complete(journalId, { lifecycle: resumed.lifecycle });
    return resumed;
  } finally {
    releaseAll(locks);
  }
}

function resumedLifecycle(workspace: WorkspaceRecord): Lifecycle {
  const unidentified =
    workspace.provenance === "automatic" &&
    workspace.namingSource === "provisional" &&
    workspace.primaryOdd === null;
  return unidentified ? "provisional" : "active";
}

/** Rename the display name immediately; the physical relocation is deferred to `relocate`. */
export async function renameWorkspace(options: RenameOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  const repository = requireRepository(env, workspace.repositoryId);
  const name = resolveWorkspaceName({ manualName: options.displayName }).name;
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    if (workspace.displayName === name && workspace.namingSource === "manual") return workspace;
    const journalId = env.registry.journal.start(workspaceScope(workspace.id), "workspace_rename", {
      workspaceId: workspace.id,
      from: workspace.displayName,
      to: name,
    });
    const renamed = env.registry.workspaces.rename(workspace.id, name, "manual");
    env.registry.journal.complete(journalId, { displayName: name });
    return renamed;
  } finally {
    releaseAll(locks);
  }
}

/**
 * Physically relocate a workspace with `git worktree move` and rename its local branch when
 * requested and safe. When the move is unsupported or unsafe the path stays and the intent is
 * exposed as `pendingMove`. An interrupted move is compensated back to the original path.
 */
export async function relocateWorkspace(options: RelocateOptions): Promise<RelocationResult> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    return await relocateLocked(env, repository, workspace, options);
  } finally {
    releaseAll(locks);
  }
}

async function relocateLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  workspace: WorkspaceRecord,
  options: RelocateOptions,
): Promise<RelocationResult> {
  const toBranch = options.toBranch ?? null;
  const blockers = structuralBlockers(env, workspace, { ignorePendingMove: true });
  if (blockers.length > 0) throw new WorkspaceBlockedError(workspace.id, blockers);

  const absoluteTarget = resolve(options.toPath);
  await mkdir(dirname(absoluteTarget), { recursive: true });
  const target = await canonicalPath(absoluteTarget);

  if (target === (await canonicalPath(workspace.path))) {
    return {
      workspace,
      relocated: true,
      previousPath: workspace.path,
      pendingMove: workspace.pendingMove,
      reason: null,
    };
  }

  if (
    workspace.kind === "root" &&
    workspace.branch !== null &&
    toBranch !== null &&
    (await isBranchPublished(env, repository, workspace.branch))
  ) {
    throw new WorkspaceBlockedError(workspace.id, [
      {
        code: "published-branch",
        detail: `branch ${workspace.branch} is published and is never renamed automatically`,
      },
    ]);
  }

  const reasons: string[] = [];
  if (workspace.kind !== "root") reasons.push("only root workspaces can be relocated");
  if (workspace.creationState !== "created") reasons.push("the workspace was not fully created");
  if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
    reasons.push(`the workspace is ${workspace.lifecycle}`);
  }
  if (workspace.gitAdminDir === null) {
    reasons.push("git worktree move is unsupported: no administrative directory");
  }
  if (!(await pathExists(workspace.path))) reasons.push("the workspace directory is missing");
  if (await pathExists(target)) reasons.push("the destination already exists");

  if (reasons.length > 0) {
    return deferRelocation(env, workspace, target, toBranch, reasons.join("; "));
  }

  const journalId = env.registry.journal.start(workspaceScope(workspace.id), "workspace_relocate", {
    workspaceId: workspace.id,
    fromPath: workspace.path,
    toPath: target,
    toBranch,
  });
  try {
    await env.git.moveWorktree(repository.primaryPath, workspace.path, target);
    if (workspace.branch !== null && toBranch !== null) {
      await env.git.runGit(target, ["branch", "-m", toBranch]);
    }
    const adminDir = await env.git.adminDir(target);
    if (adminDir === null) {
      throw new LifecycleError(`the relocated worktree has no administrative directory: ${target}`);
    }
    const marker = await env.git.readIdentityMarker(adminDir);
    if (marker !== null && marker !== workspace.id) {
      throw new LifecycleError(`the relocated worktree holds another identity marker: ${marker}`);
    }
    env.registry.workspaces.updatePath(workspace.id, target, {
      branch: toBranch ?? workspace.branch,
    });
    const settled = env.registry.workspaces.setPendingMove(workspace.id, null);
    env.registry.journal.complete(journalId, {
      workspaceId: workspace.id,
      fromPath: workspace.path,
      toPath: target,
    });
    return {
      workspace: settled,
      relocated: true,
      previousPath: workspace.path,
      pendingMove: null,
      reason: null,
    };
  } catch (error) {
    // Compensate a partially completed move; when even that fails reconciliation reports the move.
    await env.git
      .moveWorktree(repository.primaryPath, target, workspace.path)
      .catch(() => undefined);
    const restored = await pathExists(workspace.path);
    const pendingMove = restored ? { toPath: target, toBranch } : null;
    const record = env.registry.workspaces.setPendingMove(workspace.id, pendingMove);
    env.registry.journal.rollBack(journalId, { error: errorMessage(error), restored });
    return {
      workspace: record,
      relocated: false,
      previousPath: workspace.path,
      pendingMove,
      reason: errorMessage(error),
    };
  }
}

function deferRelocation(
  env: LifecycleEnv,
  workspace: WorkspaceRecord,
  toPath: string,
  toBranch: string | null,
  reason: string,
): RelocationResult {
  if (workspace.kind !== "root") {
    return {
      workspace,
      relocated: false,
      previousPath: workspace.path,
      pendingMove: workspace.pendingMove,
      reason,
    };
  }
  const journalId = env.registry.journal.start(workspaceScope(workspace.id), "workspace_relocate", {
    workspaceId: workspace.id,
    toPath,
    toBranch,
    deferred: true,
    reason,
  });
  const record = env.registry.workspaces.setPendingMove(workspace.id, { toPath, toBranch });
  env.registry.journal.complete(journalId, { deferred: true, reason });
  return {
    workspace: record,
    relocated: false,
    previousPath: workspace.path,
    pendingMove: record.pendingMove,
    reason,
  };
}

async function isBranchPublished(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  branch: string,
): Promise<boolean> {
  const configured = await env.git.runGit(
    repository.primaryPath,
    ["config", "--get", `branch.${branch}.remote`],
    { allowFailure: true },
  );
  if (configured.code === 0 && configured.stdout.trim() !== "") return true;
  const refs = await env.git.runGit(
    repository.primaryPath,
    ["for-each-ref", "--format=%(refname)", `refs/remotes/*/${branch}`],
    { allowFailure: true },
  );
  return refs.code === 0 && refs.stdout.trim() !== "";
}
