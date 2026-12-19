/**
 * Workspace tag model (S14).
 *
 * `close` means the worktree path is gone or the workspace was closed; `finished` means the
 * associated ODD has a parsed task table with every task done; `active` is the default and only
 * applies when neither other tag applies. A workspace may carry `close` and `finished` together.
 * The primary checkout carries no tag.
 */

import { existsSync } from "node:fs";
import type { WorkspaceRecord } from "../types.ts";
import { type WorkspaceOddReadOptions, workspaceFinished } from "./completion.ts";

export type WorkspaceTag = "active" | "finished" | "close";

export interface WorkspaceTagState {
  active: boolean;
  finished: boolean;
  close: boolean;
  tags: WorkspaceTag[];
}

export interface WorkspaceTagOptions extends WorkspaceOddReadOptions {
  /** The primary checkout carries no tag regardless of its directory. */
  primary?: boolean;
  /** Path existence probe override for tests. */
  pathExists?: (path: string) => boolean;
}

export function tagState(close: boolean, finished: boolean): WorkspaceTagState {
  const tags: WorkspaceTag[] = [];
  if (close) tags.push("close");
  if (finished) tags.push("finished");
  const active = tags.length === 0;
  if (active) tags.push("active");
  return { active, finished, close, tags };
}

export function primaryTagState(): WorkspaceTagState {
  return { active: false, finished: false, close: false, tags: [] };
}

export async function workspaceTags(
  workspace: WorkspaceRecord,
  options: WorkspaceTagOptions = {},
): Promise<WorkspaceTagState> {
  if (options.primary === true) return primaryTagState();
  const exists = options.pathExists ?? existsSync;
  const close = workspace.closed === true || !exists(workspace.path);
  const finished = await workspaceFinished(workspace, options);
  return tagState(close, finished);
}

/** Alias with an explicit compute-style name for callers that prefer it. */
export const computeWorkspaceTags = workspaceTags;

export type WorkspaceTagCounts = Record<WorkspaceTag, number>;

/** Counts per tag across a set of states, for the panel header (S18). */
export function countWorkspaceTags(states: readonly WorkspaceTagState[]): WorkspaceTagCounts {
  return states.reduce<WorkspaceTagCounts>(
    (counts, state) => ({
      active: counts.active + (state.active ? 1 : 0),
      finished: counts.finished + (state.finished ? 1 : 0),
      close: counts.close + (state.close ? 1 : 0),
    }),
    { active: 0, finished: 0, close: 0 },
  );
}
