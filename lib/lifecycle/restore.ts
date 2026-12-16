/**
 * Reopening a closed workspace whose path exists on disk again (S7).
 *
 * The workspace record, ODD metadata, sessions and kept branch stay durable; when the same
 * worktree path reappears (recreated by restore, by the plugin or by the user), reconciliation
 * clears the distinct close state and returns the workspace to active.
 */

import type { WorktreeInfo } from "../git/index.ts";
import type { WorkspaceRecord } from "../types.ts";
import { canonicalPath, type LifecycleEnv, pathExists } from "./env.ts";

export interface ReopenPresentWorkspaceInput {
  env: LifecycleEnv;
  workspace: WorkspaceRecord;
  entry?: WorktreeInfo | null;
}

/** Clear close/archived/missing state for a workspace whose recorded worktree is present. */
export async function reopenPresentWorkspace(
  input: ReopenPresentWorkspaceInput,
): Promise<WorkspaceRecord | null> {
  const { env, workspace } = input;
  if (!(await pathExists(workspace.path))) return null;
  const workspacePath = await canonicalPath(workspace.path);
  const entry =
    input.entry ??
    (await env.git.listWorktrees(workspace.path)).find(
      (candidate) => candidate.path === workspacePath,
    ) ??
    null;
  if (entry === null || entry.adminDir === null) return null;
  const marker = await env.git.readIdentityMarker(entry.adminDir);
  if (marker !== null && marker !== workspace.id) return null;
  if (marker === null) await env.git.writeIdentityMarker(entry.adminDir, workspace.id);
  return env.registry.workspaces.markCreated(workspace.id, {
    gitAdminDir: entry.adminDir,
    branch: entry.branch ?? workspace.branch,
    baseRevision: workspace.baseRevision ?? entry.head,
    lifecycle: "active",
    closed: false,
  });
}
