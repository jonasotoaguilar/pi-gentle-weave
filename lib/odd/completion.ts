/**
 * ODD task completion for workspace tags and auto-close.
 *
 * The associated ODD is chosen once (active, then primary, then the first associated ODD) and read
 * once: from the worktree while its directory exists — a missing or unreadable document there
 * blocks fail-closed and is never bypassed by a finished copy elsewhere — otherwise from the kept
 * branch, then from the primary checkout. Missing or unreadable ODDs are never considered
 * finished; a readable ODD with zero tasks (0/0) is finished.
 */

import { readFile as readFileFromDisk, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { runGit } from "../git/runner.ts";
import type { WorkspaceRecord } from "../types.ts";
import { type OddProgressResult, type ParsedOddTaskFile, parseOddTaskFile } from "./parse.ts";

export interface WorkspaceOddReadOptions {
  /** Primary checkout path, used as fallback for a closed worktree. */
  repositoryPath?: string | null;
  /** File reader override for tests. */
  readFile?: (path: string) => string | Promise<string>;
  /** Git runner override for tests. */
  runGit?: typeof runGit;
}

export function workspaceOddPath(workspace: WorkspaceRecord): string | null {
  if (workspace.activeOdd !== null && workspace.activeOdd !== "") return workspace.activeOdd;
  if (workspace.primaryOdd !== null && workspace.primaryOdd.path !== "") {
    return workspace.primaryOdd.path;
  }
  const associated = workspace.associatedOdds.find((odd) => odd.path !== "");
  return associated?.path ?? null;
}

/** Pure completion verdict for an already parsed progress: done === total, including 0/0. */
export function progressAllTasksDone(progress: OddProgressResult): boolean {
  return progress !== "unavailable" && progress.done === progress.total;
}

function parseOrNull(markdown: string, path: string): ParsedOddTaskFile | null {
  try {
    return parseOddTaskFile(markdown, path);
  } catch {
    return null;
  }
}

/** Best-effort primary checkout path derived from a linked worktree's admin dir. */
function inferredRepositoryPath(workspace: WorkspaceRecord): string | null {
  if (workspace.gitAdminDir === null) return null;
  const commonDir = dirname(dirname(workspace.gitAdminDir));
  return basename(commonDir) === ".git" ? dirname(commonDir) : null;
}

type BranchOddRead =
  | { kind: "content"; content: string }
  | { kind: "blocked" }
  | { kind: "absent" };

/** The tree mode of `path` on `branchRef`, or null when the path is absent from the tree. */
async function branchTreeMode(
  run: typeof runGit,
  repositoryPath: string,
  branchRef: string,
  path: string,
): Promise<string | null> {
  const result = await run(repositoryPath, ["ls-tree", "-z", branchRef, "--", path], {
    allowFailure: true,
  });
  if (result.code !== 0) return null;
  const first = result.stdout.split("\0")[0] ?? "";
  const mode = first.split(" ")[0] ?? "";
  return /^\d{6}$/.test(mode) ? mode : null;
}

/**
 * Resolve a symlink blob's target inside the same tree, exactly: relative to the link's own
 * directory, normalized without ever escaping the tree root. Returns null when the target is
 * absolute, escapes, or resolves to nothing (fail closed, never outside the tree).
 */
function resolveTreeSymlink(linkPath: string, target: string): string | null {
  if (target === "" || target.startsWith("/") || target.includes("\0")) return null;
  const segments = linkPath.split("/").slice(0, -1);
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join("/");
}

/**
 * Read the ODD from the kept branch without ever mistaking a symlink blob for its content:
 * `git show <branch>:<path>` on a mode-120000 entry yields the link target text, not the
 * document. A symlink is followed only when its target resolves exactly within the same
 * tree to a regular blob (chains included, cycles blocked); anything else is blocked
 * (fail closed) rather than falling back to some other copy. When the path simply is not
 * in the branch tree, the read is absent and the caller may use the primary checkout.
 */
async function readBranchOdd(
  run: typeof runGit,
  repositoryPath: string,
  branch: string,
  oddPath: string,
): Promise<BranchOddRead> {
  const branchRef = `refs/heads/${branch}`;
  const seen = new Set<string>();
  let currentPath = oddPath;
  for (let depth = 0; depth < 10; depth += 1) {
    if (seen.has(currentPath)) return { kind: "blocked" };
    seen.add(currentPath);
    const mode = await branchTreeMode(run, repositoryPath, branchRef, currentPath);
    if (mode === null) {
      // A symlink already followed to reach here dangling (its target is absent from
      // the tree) blocks: falling back to the primary checkout's document would
      // mistake an unrelated finished copy for the branch's own ODD.
      if (currentPath !== oddPath) return { kind: "blocked" };
      // Absent from the tree — unless ls-tree itself failed (an injected runner that only
      // knows `show`), in which case keep the legacy `show` behaviour for a regular blob.
      const probe = await run(repositoryPath, ["rev-parse", "--verify", "--quiet", branchRef], {
        allowFailure: true,
      });
      if (probe.code !== 0) return { kind: "absent" };
      const shown = await run(repositoryPath, ["show", `${branchRef}:${currentPath}`], {
        allowFailure: true,
      });
      return shown.code === 0 && shown.stdout !== ""
        ? { kind: "content", content: shown.stdout }
        : { kind: "absent" };
    }
    if (mode === "120000") {
      const shown = await run(repositoryPath, ["show", `${branchRef}:${currentPath}`], {
        allowFailure: true,
      });
      if (shown.code !== 0) return { kind: "blocked" };
      const target = shown.stdout.replace(/\n$/, "");
      const resolved = resolveTreeSymlink(currentPath, target);
      if (resolved === null) return { kind: "blocked" };
      currentPath = resolved;
      continue;
    }
    if (mode === "100644" || mode === "100755") {
      const shown = await run(repositoryPath, ["show", `${branchRef}:${currentPath}`], {
        allowFailure: true,
      });
      return shown.code === 0 && shown.stdout !== ""
        ? { kind: "content", content: shown.stdout }
        : { kind: "absent" };
    }
    return { kind: "blocked" };
  }
  return { kind: "blocked" };
}

/** Read and parse the workspace's active/associated ODD once, trying safe fallback locations. */
export async function readWorkspaceOdd(
  workspace: WorkspaceRecord,
  options: WorkspaceOddReadOptions = {},
): Promise<ParsedOddTaskFile | null> {
  const oddPath = workspaceOddPath(workspace);
  if (oddPath === null) return null;
  const read = options.readFile ?? ((path: string) => readFileFromDisk(path, "utf8"));
  const run = options.runGit ?? runGit;

  let worktreePresent = false;
  try {
    await stat(workspace.path);
    worktreePresent = true;
  } catch {
    worktreePresent = false;
  }
  try {
    const content = await read(join(workspace.path, oddPath));
    return parseOrNull(content, oddPath);
  } catch {
    // The worktree directory still exists but its ODD is missing/unreadable: fail closed.
    // Only an absent worktree directory may fall back to the kept branch / primary checkout.
    if (worktreePresent) return null;
  }

  const repositoryPath = options.repositoryPath ?? inferredRepositoryPath(workspace);
  if (repositoryPath != null && workspace.branch !== null) {
    try {
      // Fully qualified: a same-name tag must never supply the branch's ODD.
      const branchRead = await readBranchOdd(run, repositoryPath, workspace.branch, oddPath);
      if (branchRead.kind === "blocked") return null;
      if (branchRead.kind === "content") {
        const parsed = parseOrNull(branchRead.content, oddPath);
        if (parsed !== null) return parsed;
      }
    } catch {
      // Fall through to the primary checkout.
    }
  }

  if (repositoryPath != null) {
    try {
      const content = await read(join(repositoryPath, oddPath));
      return parseOrNull(content, oddPath);
    } catch {
      return null;
    }
  }
  return null;
}

export async function workspaceFinished(
  workspace: WorkspaceRecord,
  options: WorkspaceOddReadOptions = {},
): Promise<boolean> {
  const parsed = await readWorkspaceOdd(workspace, options);
  return parsed !== null && progressAllTasksDone(parsed.progress);
}

export function allTasksDone(progress: OddProgressResult): boolean;
export function allTasksDone(
  workspace: WorkspaceRecord,
  options?: WorkspaceOddReadOptions,
): Promise<boolean>;
export function allTasksDone(
  input: OddProgressResult | WorkspaceRecord,
  options: WorkspaceOddReadOptions = {},
): boolean | Promise<boolean> {
  if (typeof input === "object" && "id" in input && "path" in input) {
    return workspaceFinished(input, options);
  }
  return progressAllTasksDone(input as OddProgressResult);
}
