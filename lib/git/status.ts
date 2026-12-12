import { runGit } from "./runner.ts";

export interface StatusFacts {
  /** Tracked changes or unresolved conflicts are present. */
  dirty: boolean;
  /** Untracked, non-ignored files are present. */
  untracked: boolean;
  /** Unmerged (conflicted) paths are present. */
  conflicted: boolean;
  /** Commits ahead of the configured upstream branch; 0 when there is none. */
  ahead: number;
}

/** Whether a repository-relative path is ignored by the repository's rules. */
export async function isIgnoredPath(workspacePath: string, path: string): Promise<boolean> {
  const result = await runGit(workspacePath, ["check-ignore", "-q", "--", path], {
    allowFailure: true,
  });
  return result.code === 0;
}

/** Independent worktree facts used by lifecycle code. */
export async function statusFacts(workspacePath: string): Promise<StatusFacts> {
  const tracked = await runGit(workspacePath, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=no",
  ]);
  const untracked = await runGit(workspacePath, [
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ]);
  const conflicts = await runGit(workspacePath, ["diff", "--name-only", "-z", "--diff-filter=U"]);
  const aheadResult = await runGit(workspacePath, ["rev-list", "--count", "@{upstream}..HEAD"], {
    allowFailure: true,
  });
  const ahead = aheadResult.code === 0 ? Number.parseInt(aheadResult.stdout.trim(), 10) || 0 : 0;

  return {
    dirty: tracked.stdout.length > 0,
    untracked: untracked.stdout.length > 0,
    conflicted: conflicts.stdout.length > 0,
    ahead,
  };
}

/** Whether HEAD contains commits that are not reachable from `ref`. */
export async function hasUniqueCommits(workspacePath: string, ref: string): Promise<boolean> {
  const result = await runGit(workspacePath, ["rev-list", "--count", `${ref}..HEAD`]);
  return (Number.parseInt(result.stdout.trim(), 10) || 0) > 0;
}
