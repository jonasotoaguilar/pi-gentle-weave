import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { WorkspaceConfig } from "../config.ts";
import type { GitOps } from "./gitops.ts";

/** Split NUL-delimited Git output, dropping only the trailing terminator. */
function splitNul(value: string): string[] {
  if (value.length === 0) return [];
  const parts = value.split("\0");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

export interface WorkState {
  /** Tracked modifications (staged or unstaged) are present. */
  dirty: boolean;
  /** Untracked, non-ignored files are present. */
  untracked: boolean;
  /** Unmerged (conflicted) paths are present. */
  conflicted: boolean;
  /** Repository-relative paths whose content would be discarded. */
  paths: string[];
  /** Ignored local files that stay on disk and are never backed up. */
  notBackedUp: string[];
  /** Commits reachable from HEAD but not from the base revision; -1 when unknown. */
  uniqueCommits: number;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))].sort();
}

/** Whether the worktree shares the primary checkout's ODD documents (`odd/tasks` symlink). */
async function hasSharedOddTasks(workspacePath: string): Promise<boolean> {
  try {
    return (await lstat(join(workspacePath, "odd", "tasks"))).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Ignored local files of a worktree (repository-relative). In shared-odd mode the
 * shared documents are backed up by living in the primary checkout, so only the
 * shared `odd/tasks` symlink (and anything reported through it) is filtered out;
 * worktree-only ignored files under `odd/` (e.g. `odd/local-notes.txt`) remain
 * reportable exactly as before. In every other layout an ignored `odd/` file
 * remains reportable exactly as before.
 */
export async function listIgnoredPaths(git: GitOps, workspacePath: string): Promise<string[]> {
  const result = await git.runGit(workspacePath, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
  ]);
  const paths = uniqueSorted(splitNul(result.stdout));
  if (!(await hasSharedOddTasks(workspacePath))) return paths;
  return paths.filter(
    (path) =>
      path !== "odd" && path !== "odd/" && path !== "odd/tasks" && !path.startsWith("odd/tasks/"),
  );
}

async function modifiedPaths(git: GitOps, workspacePath: string): Promise<string[]> {
  const unstaged = await git.runGit(workspacePath, ["diff", "--name-only", "-z", "HEAD"]);
  const staged = await git.runGit(workspacePath, ["diff", "--name-only", "-z", "--cached", "HEAD"]);
  return [...splitNul(unstaged.stdout), ...splitNul(staged.stdout)];
}

async function untrackedPaths(git: GitOps, workspacePath: string): Promise<string[]> {
  const result = await git.runGit(workspacePath, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ]);
  return splitNul(result.stdout);
}

async function conflictedPaths(git: GitOps, workspacePath: string): Promise<string[]> {
  const result = await git.runGit(workspacePath, ["diff", "--name-only", "-z", "--diff-filter=U"]);
  return splitNul(result.stdout);
}

async function countUniqueCommits(
  git: GitOps,
  workspacePath: string,
  baseRevision: string | null,
): Promise<number> {
  if (baseRevision === null) return -1;
  const result = await git.runGit(workspacePath, ["rev-list", "--count", `${baseRevision}..HEAD`]);
  const count = Number.parseInt(result.stdout.trim(), 10);
  return Number.isFinite(count) ? count : -1;
}

/**
 * Observe the independent facts of a worktree: uncommitted content, ignored local files and
 * commits that the base revision does not contain. Nothing is mutated.
 */
export async function collectWorkState(
  git: GitOps,
  workspacePath: string,
  baseRevision: string | null,
): Promise<WorkState> {
  const [modified, untracked, conflicted, notBackedUp, uniqueCommits] = await Promise.all([
    modifiedPaths(git, workspacePath),
    untrackedPaths(git, workspacePath),
    conflictedPaths(git, workspacePath),
    listIgnoredPaths(git, workspacePath),
    countUniqueCommits(git, workspacePath, baseRevision),
  ]);
  const paths = uniqueSorted([...modified, ...untracked, ...conflicted]);
  return {
    dirty: modified.length > 0,
    untracked: untracked.length > 0,
    conflicted: conflicted.length > 0,
    paths,
    notBackedUp,
    uniqueCommits,
  };
}

/**
 * Discard the worktree state an explicitly confirmed removal asked to drop: tracked and staged
 * changes are reset to `HEAD`, untracked (non-ignored) files are removed. Ignored local files are
 * left in place and were already reported as not backed up.
 */
export async function discardWorktreeState(
  git: GitOps,
  workspacePath: string,
  state: WorkState,
): Promise<void> {
  if (state.dirty || state.conflicted) {
    await git.runGit(workspacePath, ["reset", "--hard", "HEAD"]);
  }
  if (state.untracked) {
    await git.runGit(workspacePath, ["clean", "-f", "-d", "-q"]);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesPattern(pattern: string, path: string): boolean {
  const normalized = pattern.replace(/^\.?\//, "").replace(/\/+$/, "");
  if (normalized === "") return false;
  if (!normalized.includes("*")) {
    return path === normalized || path.startsWith(`${normalized}/`);
  }
  const body = normalized.split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${body}$`).test(path);
}

/**
 * Whether an ignored local artifact can be regenerated by provisioning (dependencies, allowlisted
 * caches). Anything else is treated as non-regenerable user content, so cleanup fails closed.
 */
export function isRegenerableArtifact(path: string, config: WorkspaceConfig): boolean {
  if (path.split("/").includes("node_modules")) return true;
  return config.provisioning.allowlist.some((pattern) => matchesPattern(pattern, path));
}
