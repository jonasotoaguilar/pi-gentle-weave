/**
 * Read-only Git inspection used by the fixture builders and the tests that consume them.
 *
 * Every helper resolves against an explicit working directory and returns sorted, stable values,
 * so an assertion can compare two snapshots of the same repository directly.
 */

import { git } from "../core/git/helpers.ts";

/** Current HEAD revision of the checkout at `path`. */
export async function headRevision(path: string): Promise<string> {
  return (await git(path, ["rev-parse", "HEAD"])).trim();
}

/**
 * Stage-0 entries of the index at `path`, as `repository-relative path -> "mode hash"`.
 *
 * The index is the thing a supported workflow must never rewrite by accident, so tests compare
 * this map before and after an operation.
 */
export async function indexEntries(path: string): Promise<Map<string, string>> {
  const stdout = await git(path, ["ls-files", "-s", "-z"]);
  const entries = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, hash] = record.slice(0, tab).split(" ");
    entries.set(record.slice(tab + 1), `${mode ?? ""} ${hash ?? ""}`);
  }
  return entries;
}

/** Sorted `git status --porcelain` lines of the checkout at `path`. */
export async function statusEntries(path: string): Promise<string[]> {
  const stdout = await git(path, ["status", "--porcelain"]);
  return stdout
    .split("\n")
    .filter((line) => line !== "")
    .sort();
}

/** Absolute paths of every worktree Git reports for the repository at `path`. */
export async function worktreePaths(path: string): Promise<string[]> {
  const stdout = await git(path, ["worktree", "list", "--porcelain", "-z"]);
  return stdout
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => field.slice("worktree ".length))
    .sort();
}
