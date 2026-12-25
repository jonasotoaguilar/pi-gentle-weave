/**
 * ODD data shown by the manager, read once when the manager opens.
 *
 * Progress comes from the real Gentle Shell ODD task files through `lib/odd/`: a workspace's
 * active/primary/associated documents are parsed once per load, a retained document of an archived
 * workspace is labelled as a historical snapshot, and an unreadable document shows "unknown"
 * instead of a fabricated count (a readable zero-task document shows `0/0 tasks` and is
 * finished). Session rows never borrow the live shared progress for a
 * past conversation: without a recorded end-of-session snapshot they show unknown.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { runGit } from "../git/runner.ts";
import {
  oddTaskCounterForContent,
  oddTaskFilePath,
  parseOddTaskFile,
  progressAllTasksDone,
  UNKNOWN_ODD_TASK_COUNTER,
} from "../odd/index.ts";
import { listOddDocsLocal } from "../odd-panel/odd-docs.ts";
import type { WorkspaceRecord } from "../types.ts";
import type { OddRow, SessionOddView } from "./types.ts";

export type OddFileReader = (path: string) => Promise<string>;

export const UNKNOWN_ODD = UNKNOWN_ODD_TASK_COUNTER;

/**
 * Every ODD document path of a worktree: the registered paths (active/primary/associated)
 * unioned with the documents scanned on disk under `odd/tasks/*.md` for a readable live
 * worktree. Closed/missing/archived worktrees fall back to the registered paths only (their
 * documents live on the kept branch). Scanned paths are sorted so the union is deterministic.
 */
export function workspaceOddDocumentPaths(
  workspace: WorkspaceRecord,
  scan: (root: string) => readonly { file: string }[] = (root) => {
    const listing = listOddDocsLocal(root) as {
      ok: boolean;
      docs: readonly { file: string }[];
    };
    return listing.ok ? listing.docs : [];
  },
): string[] {
  const paths = workspaceOddPaths(workspace);
  const readable =
    workspace.closed !== true &&
    workspace.lifecycle !== "archived" &&
    workspace.lifecycle !== "missing" &&
    existsSync(workspace.path);
  if (!readable) return paths;
  let scanned: readonly { file: string }[] = [];
  try {
    scanned = scan(workspace.path);
  } catch {
    return paths;
  }
  const onDisk = scanned
    .map((doc) => oddTaskFilePath(doc.file))
    .filter((path) => !paths.includes(path))
    .sort();
  return [...paths, ...onDisk];
}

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
    return oddTaskCounterForContent(content);
  } catch {
    return UNKNOWN_ODD;
  }
}

export interface LoadOddRowsOptions {
  /** Primary checkout path used as fallback when a closed worktree path is gone. */
  repositoryPath?: string | null;
  read?: OddFileReader;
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
    const progress = content === null ? UNKNOWN_ODD : oddTaskCounterForContent(content);
    rows.push({
      path,
      progress: progressLabel(progress),
      source: progress === UNKNOWN_ODD ? "unknown" : source,
    });
  }
  return rows;
}

/** One document's row facts, read once: counter row, finished verdict and display title. */
export interface OddDocInfo {
  row: OddRow;
  finished: boolean;
  title: string | null;
  /** True when a document was readable from some source (worktree, kept branch, or primary). */
  readable: boolean;
}

/**
 * Load the facts of ONE ODD document of a workspace. `finished` is true when this document's
 * parsed progress has done === total, including a readable zero-task document (0/0); an
 * unreadable document is never finished. The title is the document's first `# Title`,
 * falling back to the file stem.
 */
export async function loadOddDocInfo(
  workspace: WorkspaceRecord,
  oddPath: string,
  options: LoadOddRowsOptions = {},
): Promise<OddDocInfo> {
  const source =
    workspace.lifecycle === "archived" ||
    workspace.lifecycle === "missing" ||
    workspace.closed === true
      ? "historical_snapshot"
      : "current";
  const content = await readOddContent(workspace, oddPath, options);
  if (content === null) {
    const stem = basename(oddPath).replace(/\.md$/i, "");
    return {
      row: { path: oddPath, progress: UNKNOWN_ODD, source: "unknown" },
      finished: false,
      title: stem === "" ? null : stem,
      readable: false,
    };
  }
  const progress = oddTaskCounterForContent(content);
  let finished = false;
  let title: string | null = null;
  try {
    const parsed = parseOddTaskFile(content, oddPath);
    finished = progressAllTasksDone(parsed.progress);
    title = parsed.title !== "" ? parsed.title : null;
  } catch {
    // Parse failure: finished stays false; the counter above still reflects any parsed progress.
  }
  if (title === null) {
    const stem = basename(oddPath).replace(/\.md$/i, "");
    title = stem === "" ? null : stem;
  }
  return {
    row: {
      path: oddPath,
      progress: progressLabel(progress),
      source: progress === UNKNOWN_ODD ? "unknown" : source,
    },
    finished,
    title,
    readable: true,
  };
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
