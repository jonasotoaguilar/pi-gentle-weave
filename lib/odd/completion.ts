/**
 * ODD task completion for workspace tags and auto-close.
 *
 * The associated ODD is chosen once (active, then primary, then the first associated ODD) and read
 * once: from the worktree if it still exists, otherwise from the kept branch, then from the primary
 * checkout. Missing or unreadable ODDs are never considered finished; a readable ODD with zero
 * tasks (0/0) is finished.
 */

import { readFile as readFileFromDisk } from "node:fs/promises";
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

/** Read and parse the workspace's active/associated ODD once, trying safe fallback locations. */
export async function readWorkspaceOdd(
  workspace: WorkspaceRecord,
  options: WorkspaceOddReadOptions = {},
): Promise<ParsedOddTaskFile | null> {
  const oddPath = workspaceOddPath(workspace);
  if (oddPath === null) return null;
  const read = options.readFile ?? ((path: string) => readFileFromDisk(path, "utf8"));
  const run = options.runGit ?? runGit;

  try {
    const content = await read(join(workspace.path, oddPath));
    return parseOrNull(content, oddPath);
  } catch {
    // The worktree may be closed; try the kept branch and the primary checkout below.
  }

  const repositoryPath = options.repositoryPath ?? inferredRepositoryPath(workspace);
  if (repositoryPath != null && workspace.branch !== null) {
    try {
      const shown = await run(repositoryPath, ["show", `${workspace.branch}:${oddPath}`], {
        allowFailure: true,
      });
      if (shown.code === 0 && shown.stdout !== "") {
        const parsed = parseOrNull(shown.stdout, oddPath);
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
