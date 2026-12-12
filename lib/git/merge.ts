import { GitError } from "./errors.ts";
import { splitNul } from "./internal.ts";
import { runGit } from "./runner.ts";

export interface MergeTreesOptions {
  repoPath: string;
  /** Merge base tree (the worker's base snapshot tree). */
  base: string;
  /** Ours: current parent tree. */
  ours: string;
  /** Theirs: worker result tree. */
  theirs: string;
}

export interface MergeTreesResult {
  clean: boolean;
  /** Merged tree, or null when the merge has conflicts. */
  treeHash: string | null;
  /** Repository-relative conflicted paths. */
  conflicts: string[];
}

const supportChecks = new Map<string, Promise<void>>();

async function assertMergeTreeSupported(repoPath: string): Promise<void> {
  const cached = supportChecks.get(repoPath);
  if (cached) return cached;
  const check = (async () => {
    const help = await runGit(repoPath, ["merge-tree", "-h"], { allowFailure: true });
    const text = `${help.stdout}\n${help.stderr}`;
    const missing = ["--write-tree", "--merge-base", "--name-only"].filter((flag) => {
      if (flag === "--merge-base") {
        return !text.includes("--merge-base") && !text.includes("--[no-]merge-base");
      }
      return !text.includes(flag);
    });
    if (missing.length > 0) {
      throw new GitError(
        `git merge-tree does not support ${missing.join(", ")}; git >= 2.41 is required for three-way reconciliation`,
        {
          args: ["merge-tree", "-h"],
          code: help.code,
          stdout: help.stdout,
          stderr: help.stderr,
          cwd: repoPath,
        },
      );
    }
  })();
  supportChecks.set(repoPath, check);
  try {
    await check;
  } catch (error) {
    supportChecks.delete(repoPath);
    throw error;
  }
}

/**
 * Three-way merge of trees using `git merge-tree --write-tree --merge-base`.
 * Touches no index or working tree.
 */
export async function mergeTrees(options: MergeTreesOptions): Promise<MergeTreesResult> {
  const { repoPath, base, ours, theirs } = options;
  await assertMergeTreeSupported(repoPath);

  const result = await runGit(
    repoPath,
    ["merge-tree", "--write-tree", `--merge-base=${base}`, "-z", "--name-only", ours, theirs],
    { allowFailure: true },
  );
  if (result.code !== 0 && result.code !== 1) {
    throw new GitError(`git merge-tree failed (exit ${result.code}): ${result.stderr.trim()}`, {
      args: ["merge-tree", "--write-tree", `--merge-base=${base}`, ours, theirs],
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      cwd: repoPath,
    });
  }

  const tokens = splitNul(result.stdout);
  const treeHash = tokens[0];
  if (!treeHash) {
    throw new GitError("git merge-tree produced no tree", {
      args: ["merge-tree", "--write-tree", `--merge-base=${base}`, ours, theirs],
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      cwd: repoPath,
    });
  }

  if (result.code === 0) {
    return { clean: true, treeHash, conflicts: [] };
  }

  const conflicts: string[] = [];
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || token.length === 0) break;
    conflicts.push(token);
  }
  return { clean: false, treeHash: null, conflicts: [...new Set(conflicts)] };
}
