/**
 * ODD data shown by the manager (PRD 4.6), read once when the manager opens.
 *
 * Progress comes from the real Gentle Shell ODD task files through `lib/odd/`: a workspace's
 * active/primary/associated documents are parsed once per load, a retained document of an archived
 * workspace is labelled as a historical snapshot, and an unreadable or unparsable document shows
 * "unknown" instead of a fabricated count. Session rows never borrow the live shared progress for a
 * past conversation: without a recorded end-of-session snapshot they show unknown.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runGit } from "../git/runner.ts";
import { parseOddTaskFile } from "../odd/index.ts";
import type { WorkspaceRecord } from "../types.ts";
import type { OddRow, SessionOddView } from "./types.ts";

export type OddFileReader = (path: string) => Promise<string>;

export const UNKNOWN_ODD = "unknown";

/** Repository-relative ODD paths of a workspace: active first, then primary, then associated. */
export function workspaceOddPaths(workspace: WorkspaceRecord): string[] {
  const paths: string[] = [];
  const add = (path: string | null): void => {
    if (path !== null && path !== "" && !paths.includes(path)) paths.push(path);
  };
  add(workspace.activeOdd);
  add(workspace.primaryOdd?.path ?? null);
  for (const odd of workspace.associatedOdds) add(odd.path);
  return paths;
}

function progressLabel(progress: string): string {
  return progress === UNKNOWN_ODD ? UNKNOWN_ODD : `${progress} tasks`;
}

/** Parse one ODD document; never throws. */
export async function readOddProgress(
  workspacePath: string,
  oddPath: string,
  read: OddFileReader = (path) => readFile(path, "utf8"),
): Promise<string> {
  try {
    const content = await read(join(workspacePath, oddPath));
    const parsed = parseOddTaskFile(content, oddPath);
    if (parsed.progress === "unavailable") return UNKNOWN_ODD;
    return `${parsed.progress.done}/${parsed.progress.total}`;
  } catch {
    return UNKNOWN_ODD;
  }
}

export interface LoadOddRowsOptions {
  /** Primary checkout path used as fallback when a closed worktree path is gone. */
  repositoryPath?: string | null;
  read?: OddFileReader;
}

function parseProgressContent(content: string, path: string): string {
  try {
    const parsed = parseOddTaskFile(content, path);
    if (parsed.progress === "unavailable") return UNKNOWN_ODD;
    return `${parsed.progress.done}/${parsed.progress.total}`;
  } catch {
    return UNKNOWN_ODD;
  }
}

async function readOddContent(
  workspace: WorkspaceRecord,
  path: string,
  options: LoadOddRowsOptions,
): Promise<string | null> {
  const read = options.read ?? ((target: string) => readFile(target, "utf8"));
  try {
    return await read(join(workspace.path, path));
  } catch {
    // Closed worktrees keep their ODD on the kept branch or in the primary checkout.
  }
  const repositoryPath = options.repositoryPath ?? null;
  if (workspace.branch !== null && repositoryPath !== null) {
    try {
      const shown = await runGit(repositoryPath, ["show", `${workspace.branch}:${path}`], {
        allowFailure: true,
      });
      if (shown.code === 0 && shown.stdout !== "") return shown.stdout;
    } catch {
      // Fall through to the primary checkout copy.
    }
  }
  if (repositoryPath !== null) {
    try {
      return await read(join(repositoryPath, path));
    } catch {
      return null;
    }
  }
  return null;
}

export async function loadOddRows(
  workspace: WorkspaceRecord,
  optionsOrRead?: LoadOddRowsOptions | OddFileReader,
): Promise<OddRow[]> {
  const options: LoadOddRowsOptions =
    typeof optionsOrRead === "function" ? { read: optionsOrRead } : (optionsOrRead ?? {});
  const source =
    workspace.lifecycle === "archived" ||
    workspace.lifecycle === "missing" ||
    workspace.closed === true
      ? "historical_snapshot"
      : "current";
  const rows: OddRow[] = [];
  for (const path of workspaceOddPaths(workspace)) {
    const content = await readOddContent(workspace, path, options);
    const progress = content === null ? UNKNOWN_ODD : parseProgressContent(content, path);
    rows.push({
      path,
      progress: progressLabel(progress),
      source: progress === UNKNOWN_ODD ? "unknown" : source,
    });
  }
  return rows;
}

export interface SessionOddInput {
  sessionId: string;
  currentSessionId: string;
  isBoundWorkspace: boolean;
  activeOdd: string | null;
  odds: readonly OddRow[];
}

/**
 * The ODD cell of one session row.
 *
 * Only the conversation that is running in the bound workspace shares the live ODD progress; the
 * registry records no end-of-session snapshot, so every other conversation reports unknown.
 */
export function sessionOddView(input: SessionOddInput): SessionOddView {
  if (input.sessionId !== input.currentSessionId || !input.isBoundWorkspace) {
    return { kind: "unknown", text: "unknown (no end-of-session snapshot recorded)" };
  }
  const active = input.odds.find((odd) => odd.path === input.activeOdd) ?? input.odds[0] ?? null;
  if (active === null) {
    return { kind: "unknown", text: "unknown (no active ODD)" };
  }
  return { kind: "current", text: `${active.path} ${active.progress} (shared, current)` };
}
