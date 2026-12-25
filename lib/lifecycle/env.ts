import { statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createDebugLog, type DebugLog } from "../observability/index.ts";
import {
  acquireParentLock,
  acquireRepoLock,
  defaultStateDir,
  type LockHandle,
} from "../registry/index.ts";
import type {
  Lifecycle,
  RepositoryId,
  RepositoryRecord,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import { systemClock } from "../types.ts";
import { LifecycleError, WorkspaceNotFoundError } from "./errors.ts";
import { type GitOps, gitOps } from "./gitops.ts";
import type { LifecycleContext } from "./types.ts";

export interface LifecycleEnv {
  registry: LifecycleContext["registry"];
  config: LifecycleContext["config"];
  git: GitOps;
  lockDir: string;
  /** Opt-in, bounded debug log under the state directory; a no-op when `config.debug` is off. */
  debug: DebugLog;
  now(): number;
  repoLock(repositoryId: RepositoryId): LockHandle;
  parentLock(workspaceId: WorkspaceId): LockHandle;
}

/** Resolve the shared environment of one lifecycle operation. */
export function lifecycleEnv(context: LifecycleContext): LifecycleEnv {
  const clock = context.clock ?? systemClock;
  const lockDir = context.lockDir ?? defaultStateDir();
  return {
    registry: context.registry,
    config: context.config,
    git: gitOps(context.git),
    lockDir,
    debug: createDebugLog({
      stateDir: lockDir,
      enabled: context.config.debug,
      clock,
    }),
    now: () => clock.now(),
    repoLock: (repositoryId) => acquireRepoLock(lockDir, repositoryId),
    parentLock: (workspaceId) => acquireParentLock(lockDir, workspaceId),
  };
}

/**
 * Acquire the locks of an operation in a fixed order: the per-parent lock first (when the
 * operation belongs to a parent workspace) and the per-repository lock last, so two processes
 * never deadlock. A partially acquired set is released best-effort if a later acquisition fails,
 * so the acquisition error is the one reported.
 */
export function acquireLocks(
  env: LifecycleEnv,
  parentLockId: WorkspaceId | null,
  repositoryId: RepositoryId,
): LockHandle[] {
  const handles: LockHandle[] = [];
  try {
    if (parentLockId !== null) handles.push(env.parentLock(parentLockId));
    handles.push(env.repoLock(repositoryId));
    return handles;
  } catch (error) {
    try {
      releaseAll(handles);
    } catch {
      // The acquisition failure is the error to report; a release failure here must not mask it.
    }
    throw error;
  }
}

/**
 * Release every handle, innermost first.
 *
 * Every handle is attempted even when an earlier release fails; the failures are then thrown
 * together as one `AggregateError`, so a lost ownership is propagated, not hidden, and no handle
 * is skipped because a sibling failed.
 */
export function releaseAll(handles: LockHandle[]): void {
  const errors: unknown[] = [];
  for (const handle of [...handles].reverse()) {
    try {
      handle.release();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, `releaseAll: ${errors.length} lock releases failed`);
  }
}

/** Journal scope of a repository-wide operation. */
export function repoScope(repositoryId: RepositoryId): string {
  return `repo:${repositoryId}`;
}

/** Journal scope of an operation bound to one workspace. */
export function workspaceScope(workspaceId: WorkspaceId): string {
  return `workspace:${workspaceId}`;
}

/**
 * Resolve the canonical identity of the repository containing `repoPath` and upsert its durable
 * record. Every operation starts here because registry rows reference the repository.
 */
export async function resolveRecordRepository(
  env: LifecycleEnv,
  repoPath: string,
): Promise<RepositoryRecord> {
  const info = await env.git.resolveRepository(repoPath);
  return env.registry.repositories.upsert({
    commonDir: info.commonDir,
    primaryPath: info.primaryPath,
  });
}

export function requireWorkspace(env: LifecycleEnv, workspaceId: WorkspaceId): WorkspaceRecord {
  const workspace = env.registry.workspaces.get(workspaceId);
  if (workspace === null) throw new WorkspaceNotFoundError(workspaceId);
  return workspace;
}

export function requireRepository(env: LifecycleEnv, repositoryId: RepositoryId): RepositoryRecord {
  const repository = env.registry.repositories.get(repositoryId);
  if (repository === null) {
    throw new LifecycleError(`repository not found: ${repositoryId}`);
  }
  return repository;
}

/** Human-readable message of an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Canonical absolute path; falls back to the resolved input when the path is gone. */
export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  return realpath(absolute).catch(() => absolute);
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Whether a failed `stat` says the path itself is gone: missing, or under a non-directory.
 */
function isGoneError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Whether `path` is a directory right now.
 *
 * A workspace is live only while its directory is; a regular file in its place, or an ancestor that
 * is no longer a directory (`ENOTDIR`), means the workspace is gone. Any other failure is rethrown,
 * because it says nothing about the workspace itself.
 */
export async function directoryExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch (error) {
    if (isGoneError(error)) return false;
    throw error;
  }
}

/**
 * `directoryExists`, read synchronously.
 *
 * For a caller whose critical section must not span an await (the continuation's parent lock):
 * same answer, same meaning of a missing path or one below a non-directory.
 */
export function directoryExistsSync(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    if (isGoneError(error)) return false;
    throw error;
  }
}

/** Lifecycles that describe a usable workspace; `archived` and `missing` are recovery states. */
export const ACTIVE_LIFECYCLES: ReadonlySet<Lifecycle> = new Set<Lifecycle>([
  "provisional",
  "active",
  "suspended",
]);

/**
 * Why a registry record is not a live workspace; empty when it is.
 *
 * The reasons are the user-facing wording used everywhere a recorded workspace is reported as
 * gone, so a caller never invents its own.
 */
export function livenessReasons(
  workspace: WorkspaceRecord,
  pathExists: (path: string) => boolean,
): string[] {
  const reasons: string[] = [];
  if (!ACTIVE_LIFECYCLES.has(workspace.lifecycle)) {
    reasons.push(`the registry lifecycle is ${workspace.lifecycle}`);
  }
  if (!pathExists(workspace.path)) reasons.push("its directory no longer exists");
  return reasons;
}

/** Current `HEAD` commit of a worktree, or null when it cannot be read. */
export async function headRevision(git: GitOps, path: string): Promise<string | null> {
  const result = await git.runGit(path, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
  if (result.code !== 0) return null;
  const value = result.stdout.trim();
  return value === "" ? null : value;
}
