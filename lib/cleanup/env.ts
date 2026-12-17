/**
 * Shared environment of the cleanup operations (PRD 4.5.1).
 *
 * Cleanup takes its own exclusion locks (`cleanup:<id>` scope) only around one candidate at a
 * time: the lifecycle removal path acquires its own locks, so a shared lock file would deadlock
 * this process against itself. Contention therefore fails closed instead of waiting.
 */

import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { WorkspaceConfig } from "../config.ts";
import { type GitOps, gitOps } from "../lifecycle/index.ts";
import {
  acquireParentLock,
  defaultStateDir,
  type LockHandle,
  type Registry,
} from "../registry/index.ts";
import type { WorkspaceId } from "../types.ts";

/** A contended cleanup lock fails immediately; cleanup never blocks on another operation. */
const CLEANUP_LOCK_TIMEOUT_MS = 0;

export interface CleanupContext {
  registry: Registry;
  config: WorkspaceConfig;
  /** Directory holding the cross-process lock files. Defaults to the state directory. */
  lockDir?: string;
  /** Canonical worktree directories holding a live Pi session; even force cleanup leaves them. */
  liveSessionPaths?: readonly string[] | undefined;
}

export interface CleanupEnv {
  registry: Registry;
  config: WorkspaceConfig;
  git: GitOps;
  lockDir: string;
  liveSessionPaths: readonly string[];
  /** Per-workspace exclusion lock of one candidate operation. */
  workspaceLock(workspaceId: WorkspaceId): LockHandle;
}

export function cleanupEnv(context: CleanupContext): CleanupEnv {
  const lockDir = context.lockDir ?? defaultStateDir();
  return {
    registry: context.registry,
    config: context.config,
    git: gitOps(undefined),
    lockDir,
    liveSessionPaths: context.liveSessionPaths ?? [],
    workspaceLock: (workspaceId) =>
      acquireParentLock(lockDir, `cleanup:${workspaceId}`, { timeoutMs: CLEANUP_LOCK_TIMEOUT_MS }),
  };
}

/** Canonical absolute path; falls back to the resolved input when the path is gone. */
export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  return realpath(absolute).catch(() => absolute);
}

/** Human-readable message of an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
