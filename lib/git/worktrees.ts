import { realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ParsedWorktree, parseWorktreeList } from "./internal.ts";
import { resolveRepository } from "./repository.ts";
import { runGit } from "./runner.ts";

export interface WorktreeInfo extends ParsedWorktree {
  /** Canonical Git administrative directory, or null for the primary checkout. */
  adminDir: string | null;
}

export interface CreateWorktreeOptions {
  repoPath: string;
  path: string;
  branch?: string;
  startPoint: string;
  detach?: boolean;
  /** Unique id of the attempt creating the worktree; written in its admin dir for cleanup ownership. */
  ownerToken?: string;
}

export interface MaterializeSnapshotOptions {
  repoPath: string;
  commitHash: string;
  path: string;
}

function isFsError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

async function assertDestinationAbsent(path: string): Promise<void> {
  try {
    await stat(path);
  } catch (error) {
    if (isFsError(error, "ENOENT")) return;
    throw error;
  }
  throw new Error(`Destination already exists: ${path}`);
}

/** List actual worktrees, including paths containing spaces or newlines. */
export async function listWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  const { commonDir } = await resolveRepository(cwd);
  const listing = await runGit(cwd, ["worktree", "list", "--porcelain", "-z"]);
  const result: WorktreeInfo[] = [];
  for (const entry of parseWorktreeList(listing.stdout)) {
    let path = entry.path;
    try {
      path = await realpath(entry.path);
    } catch {
      // Prunable worktrees point at paths that no longer exist.
    }
    let adminDir: string | null = null;
    const gitDir = await runGit(entry.path, ["rev-parse", "--absolute-git-dir"], {
      allowFailure: true,
    });
    if (gitDir.code === 0) {
      const resolved = await realpath(gitDir.stdout.trim()).catch(() => gitDir.stdout.trim());
      adminDir = resolved === commonDir ? null : resolved;
    }
    result.push({ ...entry, path, adminDir });
  }
  return result;
}

/**
 * Add a worktree at `path` from `startPoint`. Never overwrites an existing
 * destination and never passes `--force`.
 */
export async function createWorktree(options: CreateWorktreeOptions): Promise<void> {
  const { repoPath, path, branch, startPoint, detach, ownerToken } = options;
  if (detach === true && branch !== undefined) {
    throw new Error("createWorktree accepts either a branch or detach, not both");
  }
  await assertDestinationAbsent(path);
  const args = ["worktree", "add"];
  if (detach === true) {
    args.push("--detach");
  } else if (branch !== undefined) {
    args.push("-b", branch);
  }
  args.push(path, startPoint);
  await runGit(repoPath, args);
  if (ownerToken !== undefined) {
    const admin = await runGit(path, ["rev-parse", "--absolute-git-dir"], { allowFailure: true });
    const adminDir = admin.stdout.trim();
    if (admin.code !== 0 || adminDir === "") {
      await cleanupUnrecordedWorktree(repoPath, path, branch);
      throw new Error(`could not resolve the admin dir of the created worktree: ${path}`);
    }
    try {
      await writeFile(join(adminDir, "pi-owner-token"), ownerToken, "utf8");
    } catch (error) {
      await cleanupUnrecordedWorktree(repoPath, path, branch, adminDir);
      throw error;
    }
  }
}

/** Remove a worktree this call just created (and its branch) when ownership recording fails. */
async function cleanupUnrecordedWorktree(
  repoPath: string,
  path: string,
  branch: string | undefined,
  adminDir: string | null = null,
): Promise<void> {
  try {
    const removed = await runGit(repoPath, ["worktree", "remove", "--force", path], {
      allowFailure: true,
    });
    if (removed.code !== 0 && adminDir !== null) {
      await rm(adminDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch {
    // Best-effort cleanup; the original token-write error is what the caller reports.
  }
  if (branch !== undefined) {
    try {
      await runGit(repoPath, ["branch", "-D", branch], { allowFailure: true });
    } catch {
      // Best-effort cleanup; never mask the original token-write error.
    }
  }
}

/** Remove a worktree without force; a dirty worktree makes git refuse. */
export async function removeWorktree(
  repoPath: string,
  path: string,
  options: { force?: boolean } = {},
): Promise<void> {
  await runGit(repoPath, [
    "worktree",
    "remove",
    ...(options.force === true ? ["--force"] : []),
    path,
  ]);
}

/** Move a registered worktree to a new path. */
export async function moveWorktree(repoPath: string, from: string, to: string): Promise<void> {
  await runGit(repoPath, ["worktree", "move", from, to]);
}

/** Create a detached worktree at a snapshot commit. */
export async function materializeSnapshot(options: MaterializeSnapshotOptions): Promise<void> {
  const { repoPath, commitHash, path } = options;
  await assertDestinationAbsent(path);
  await runGit(repoPath, ["worktree", "add", "--detach", path, commitHash]);
}
