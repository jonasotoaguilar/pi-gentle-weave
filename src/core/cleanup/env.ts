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
import { type EligibilityContext, type GitOps, gitOps } from "../lifecycle/index.ts";
import {
  acquireParentLock,
  acquireRepoLock,
  defaultStateDir,
  type LockHandle,
  type Registry,
} from "../registry/index.ts";
import type { RepositoryId, WorkspaceId } from "../types.ts";

/** A contended cleanup lock fails immediately; cleanup never blocks on another operation. */
const CLEANUP_LOCK_TIMEOUT_MS = 0;

export interface CleanupContext {
  registry: Registry;
  config: WorkspaceConfig;
  /** Directory holding the cross-process lock files. Defaults to the state directory. */
  lockDir?: string;
}

export interface CleanupEnv {
  registry: Registry;
  config: WorkspaceConfig;
  git: GitOps;
  lockDir: string;
  /** Per-repository exclusion lock of one candidate operation. */
  repoLock(repositoryId: RepositoryId): LockHandle;
  /** Per-workspace exclusion lock of one candidate operation. */
  workspaceLock(workspaceId: WorkspaceId): LockHandle;
  eligibilityContext(currentWorkspaceId: WorkspaceId | null): EligibilityContext;
}

export function cleanupEnv(context: CleanupContext): CleanupEnv {
  const lockDir = context.lockDir ?? defaultStateDir();
  return {
    registry: context.registry,
    config: context.config,
    git: gitOps(undefined),
    lockDir,
    repoLock: (repositoryId) =>
      acquireRepoLock(lockDir, `cleanup:${repositoryId}`, { timeoutMs: CLEANUP_LOCK_TIMEOUT_MS }),
    workspaceLock: (workspaceId) =>
      acquireParentLock(lockDir, `cleanup:${workspaceId}`, { timeoutMs: CLEANUP_LOCK_TIMEOUT_MS }),
    eligibilityContext(currentWorkspaceId) {
      const eligibility: EligibilityContext = {
        registry: context.registry,
        config: context.config,
        lockDir,
      };
      if (currentWorkspaceId !== null) eligibility.currentWorkspaceId = currentWorkspaceId;
      return eligibility;
    },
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
