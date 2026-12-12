import { buildWorktreeTree, commitTree } from "./internal.ts";
import { runGit } from "./runner.ts";

export interface CaptureSnapshotOptions {
  snapshotId: string;
  /** Repository-relative pathspecs/globs excluded from the captured tree. */
  exclude?: string[];
}

export interface SnapshotResult {
  treeHash: string;
  commitHash: string;
  headRevision: string | null;
}

/**
 * Capture the worktree's current content (tracked modifications, deletions,
 * staged and unstaged changes and eligible untracked files) into a tree, wrap it
 * in a commit and pin that commit on a private ref.
 *
 * A temporary `GIT_INDEX_FILE` is used, so the workspace index, HEAD, branch,
 * stash and working files are never modified. Ignored files are excluded by git.
 */
export async function captureSnapshot(
  workspacePath: string,
  options: CaptureSnapshotOptions,
): Promise<SnapshotResult> {
  const { treeHash, headRevision } = await buildWorktreeTree(workspacePath, options.exclude ?? []);
  const commitHash = await commitTree(
    workspacePath,
    treeHash,
    headRevision,
    `pi-workspaces snapshot ${options.snapshotId}`,
  );
  await runGit(workspacePath, [
    "update-ref",
    `refs/pi-workspaces/snapshots/${options.snapshotId}`,
    commitHash,
  ]);
  return { treeHash, commitHash, headRevision };
}
