import { link, mkdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { newId } from "../ids.ts";
import { GitError } from "./errors.ts";
import { parseWorktreeList } from "./internal.ts";
import { runGit } from "./runner.ts";

export interface RepositoryInfo {
  /** Canonical absolute path of the Git common directory. */
  commonDir: string;
  /** Canonical absolute path of the checkout containing the queried directory. */
  topLevel: string;
  /** Canonical absolute path of the main (protected) worktree. */
  primaryPath: string;
  isLinkedWorktree: boolean;
}

function isFsError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * Resolve the repository identity facts for a directory.
 * All returned paths are canonical (realpath) absolute paths.
 */
export async function resolveRepository(cwd: string): Promise<RepositoryInfo> {
  const common = (await runGit(cwd, ["rev-parse", "--git-common-dir"])).stdout.trim();
  const top = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).stdout.trim();
  const commonDir = await realpath(isAbsolute(common) ? common : resolve(cwd, common));
  const topLevel = await realpath(top);

  const listing = await runGit(cwd, ["worktree", "list", "--porcelain", "-z"]);
  const first = parseWorktreeList(listing.stdout)[0];
  if (!first) {
    throw new GitError("git worktree list returned no worktrees", {
      args: ["worktree", "list", "--porcelain", "-z"],
      code: 0,
      stdout: listing.stdout,
      stderr: listing.stderr,
      cwd,
    });
  }
  const primaryPath = await realpath(first.path);
  return {
    commonDir,
    topLevel,
    primaryPath,
    isLinkedWorktree: topLevel !== primaryPath,
  };
}

/**
 * Read the repository's durable identity UUID, creating it atomically if absent.
 * The id lives at `<commonDir>/pi-workspaces/repo-id` and is never derived from
 * remotes, directory names or branches.
 */
export async function readOrCreateRepoId(commonDir: string): Promise<string> {
  const markerDir = join(commonDir, "pi-workspaces");
  const markerPath = join(markerDir, "repo-id");
  await mkdir(markerDir, { recursive: true });

  try {
    const existing = (await readFile(markerPath, "utf8")).trim();
    if (existing.length > 0) return existing;
  } catch (error) {
    if (!isFsError(error, "ENOENT")) throw error;
  }

  const candidate = newId();
  // Write the complete value to a private file first, then hard-link it into
  // place: `link` fails with EEXIST atomically, so concurrent creators agree on
  // one complete id and never observe a partially written marker.
  const tempPath = join(markerDir, `.repo-id-${newId()}`);
  try {
    await writeFile(tempPath, candidate, { flag: "wx" });
    try {
      await link(tempPath, markerPath);
      return candidate;
    } catch (error) {
      if (!isFsError(error, "EEXIST")) throw error;
      const existing = (await readFile(markerPath, "utf8")).trim();
      if (existing.length > 0) return existing;
      // Repair a pre-existing empty marker without racing on a half-written file.
      await writeFile(markerPath, candidate);
      return candidate;
    }
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}
