import { realpath } from "node:fs/promises";
import {
  type CreateWorktreeOptions,
  createWorktree,
  type GitResult,
  hasUniqueCommits,
  listWorktrees,
  moveWorktree,
  type RepositoryInfo,
  type RunGitOptions,
  readIdentityMarker,
  removeWorktree,
  resolveRepository,
  runGit,
  type StatusFacts,
  statusFacts,
  type WorktreeInfo,
  writeIdentityMarker,
} from "../git/index.ts";

/**
 * Every Git operation the lifecycle engine performs.
 *
 * The real implementation is `defaultGitOps`; adapters and tests may override individual
 * operations (for example to observe ordering or to simulate a Git refusal) without changing
 * the engine.
 */
export interface GitOps {
  resolveRepository(cwd: string): Promise<RepositoryInfo>;
  listWorktrees(cwd: string): Promise<WorktreeInfo[]>;
  createWorktree(options: CreateWorktreeOptions): Promise<void>;
  removeWorktree(repoPath: string, path: string, options?: { force?: boolean }): Promise<void>;
  moveWorktree(repoPath: string, from: string, to: string): Promise<void>;
  statusFacts(workspacePath: string): Promise<StatusFacts>;
  hasUniqueCommits(workspacePath: string, ref: string): Promise<boolean>;
  writeIdentityMarker(adminDir: string, workspaceId: string): Promise<void>;
  readIdentityMarker(adminDir: string): Promise<string | null>;
  /** Absolute Git administrative directory of a linked worktree, or null when `path` is not one. */
  adminDir(path: string): Promise<string | null>;
  runGit(cwd: string, args: readonly string[], options?: RunGitOptions): Promise<GitResult>;
}

async function linkedAdminDir(path: string): Promise<string | null> {
  const result = await runGit(path, ["rev-parse", "--absolute-git-dir"], { allowFailure: true });
  if (result.code !== 0) return null;
  const value = result.stdout.trim();
  if (value === "") return null;
  return realpath(value).catch(() => value);
}

/** The Git layer as the lifecycle engine uses it. */
export const defaultGitOps: GitOps = {
  resolveRepository,
  listWorktrees,
  createWorktree,
  removeWorktree,
  moveWorktree,
  statusFacts,
  hasUniqueCommits,
  writeIdentityMarker,
  readIdentityMarker,
  adminDir: linkedAdminDir,
  runGit,
};

/** Merge caller overrides over the real Git layer. */
export function gitOps(overrides: Partial<GitOps> | undefined): GitOps {
  return overrides === undefined ? defaultGitOps : { ...defaultGitOps, ...overrides };
}
