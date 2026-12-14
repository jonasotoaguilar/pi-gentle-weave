/**
 * Cleanup of managed root worktrees (S13).
 *
 * Two modes decide who may go:
 * - `clean` removes only a worktree with nothing uncommitted: the branch keeps every commit, so
 *   nothing a person wrote is lost on disk.
 * - `force` also removes a worktree with uncommitted changes, and the preview states what that
 *   would cost (modified and untracked paths).
 *
 * Sessions do not protect a worktree and are not deleted with it: the conversations keep their
 * records and fall back to the project's primary checkout. A live writer lease does protect it,
 * the bound workspace is never a candidate, and the branch is always kept.
 */

import { existsSync } from "node:fs";
import type { GitOps } from "../lifecycle/index.ts";
import { collectWorkState } from "../lifecycle/workstate.ts";
import type { Registry } from "../registry/index.ts";
import { getLease, isOwnerAlive } from "../registry/index.ts";
import type { WorkspaceId } from "../types.ts";
import { canonicalPath } from "./env.ts";
import { measureWorkspaceBytes } from "./measure.ts";

export type CleanupMode = "clean" | "force";

export interface WorkspacePlan {
  /** A Git worktree with no registry record: created outside the plugin by the agent or by hand. */
  unmanaged?: boolean;
  workspaceId: WorkspaceId;
  displayName: string;
  path: string;
  branch: string | null;
  lifecycle: string;
  /** Whether the tree carries anything uncommitted (modified, untracked or conflicted). */
  dirty: boolean;
  /** Paths a `force` removal would discard, for the confirmation. */
  uncommitted: { modified: number; untracked: number } | null;
  /** Uncommitted line movement (sum of git numstat) that a force removal would discard. */
  lines?: { added: number; removed: number } | undefined;
  /** Bytes on disk the removal would release, when measurable. */
  reclaimableBytes?: number | null;
  removable: boolean;
  reasons: string[];
}

export interface WorkspacePlansInput {
  registry: Registry;
  git: GitOps;
  repositoryId: string;
  /** Primary checkout path of the repository, for listing its worktrees. */
  primaryPath?: string | undefined;
  currentWorkspaceId: WorkspaceId | null;
  mode: CleanupMode;
  /** Restrict the plan to these workspace ids (managed id or `unmanaged:<path>`). */
  only?: readonly string[] | undefined;
}

/** Root worktrees of one repository, each with its removal verdict for the chosen mode. */
export async function workspacePlans(input: WorkspacePlansInput): Promise<WorkspacePlan[]> {
  const plans: WorkspacePlan[] = [];
  const workspaces = input.registry.workspaces
    .list({ repositoryId: input.repositoryId, kind: "root" })
    .filter((workspace) => workspace.lifecycle !== "archived" && workspace.lifecycle !== "missing")
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  const wanted = input.only === undefined ? null : new Set(input.only);
  for (const workspace of workspaces) {
    if (wanted !== null && !wanted.has(workspace.id)) continue;
    if (!existsSync(workspace.path)) continue;
    const reasons: string[] = [];
    const lease =
      safeLease(input.registry, workspace.id) !== null && leaseAlive(input.registry, workspace.id);
    if (workspace.id === input.currentWorkspaceId) reasons.push("current workspace");
    if (lease) reasons.push("active lease");

    let dirty = false;
    let uncommitted: WorkspacePlan["uncommitted"] = null;
    try {
      const state = await collectWorkState(input.git, workspace.path, workspace.baseRevision);
      dirty = state.dirty || state.untracked || state.conflicted;
      uncommitted = { modified: state.paths.length, untracked: state.untracked ? 1 : 0 };
    } catch {
      reasons.push("work state unknown");
    }
    if (dirty && input.mode === "clean") reasons.push("uncommitted changes");

    plans.push({
      workspaceId: workspace.id,
      displayName: workspace.displayName,
      path: workspace.path,
      branch: workspace.branch,
      lifecycle: workspace.lifecycle,
      dirty,
      uncommitted,
      lines: await uncommittedLines(input.git, workspace.path),
      reclaimableBytes: reasons.length === 0 ? await measureWorkspaceBytes(workspace.path) : null,
      removable: reasons.length === 0,
      reasons,
    });
  }
  // Every worktree Git knows is a candidate, ours or not: a worktree created by the agent with
  // bash has no registry record and still takes disk and attention.
  // Every registered workspace counts, children included: an unregistered worktree row is only for
  // the ones Git knows that no record covers.
  const registeredPaths = new Set(
    input.registry.workspaces.list({ repositoryId: input.repositoryId }).map((w) => w.path),
  );
  if (input.primaryPath !== undefined) {
    const known = new Set([...registeredPaths, await canonicalPath(input.primaryPath)]);
    let listed: Awaited<ReturnType<GitOps["listWorktrees"]>> = [];
    try {
      listed = await input.git.listWorktrees(input.primaryPath);
    } catch {
      listed = [];
    }
    for (const worktree of listed) {
      const path = await canonicalPath(worktree.path);
      if (known.has(path) || worktree.adminDir === null) continue;
      if (path === (await canonicalPath(input.primaryPath))) continue;
      if (wanted !== null && !wanted.has(`unmanaged:${path}`)) continue;
      const reasons: string[] = [];
      let dirty = false;
      let uncommitted: WorkspacePlan["uncommitted"] = null;
      let lines: WorkspacePlan["lines"];
      try {
        const state = await collectWorkState(input.git, path, null);
        dirty = state.dirty || state.untracked || state.conflicted;
        uncommitted = { modified: state.paths.length, untracked: state.untracked ? 1 : 0 };
        lines = await uncommittedLines(input.git, path);
      } catch {
        reasons.push("work state unknown");
      }
      if (dirty && input.mode === "clean") reasons.push("uncommitted changes");
      const reclaimableBytes = reasons.length === 0 ? await measureWorkspaceBytes(path) : null;
      plans.push({
        unmanaged: true,
        workspaceId: `unmanaged:${path}`,
        displayName: worktree.branch ?? path,
        path,
        branch: worktree.branch ?? null,
        lifecycle: "active",
        dirty,
        uncommitted,
        lines,
        reclaimableBytes,
        removable: reasons.length === 0,
        reasons,
      });
    }
  }
  return plans;
}

function safeLease(registry: Registry, workspaceId: WorkspaceId) {
  try {
    return getLease(workspaceId, { dbPath: registry.dbPath });
  } catch {
    return null;
  }
}

function leaseAlive(registry: Registry, workspaceId: WorkspaceId): boolean {
  const lease = safeLease(registry, workspaceId);
  if (lease === null) return false;
  return isOwnerAlive({ pid: lease.ownerPid, startMarker: lease.ownerStartMarker });
}

export interface WorkspaceTotals {
  removable: number;
  total: number;
  /** Removable ones that would discard uncommitted changes (only possible in `force`). */
  lossy: number;
  /** Uncommitted paths the removal would discard. */
  modified: number;
  untracked: number;
  /** Uncommitted lines a force removal would discard, summed over the removable dirty ones. */
  added: number;
  removed: number;
  /** Bytes on disk the removal would release, when measurable. */
  reclaimableBytes: number;
}

export function workspaceTotals(plans: readonly WorkspacePlan[]): WorkspaceTotals {
  const removable = plans.filter((plan) => plan.removable);
  return {
    removable: removable.length,
    total: plans.length,
    lossy: removable.filter((plan) => plan.dirty).length,
    modified: removable.reduce((sum, plan) => sum + (plan.uncommitted?.modified ?? 0), 0),
    untracked: removable.reduce((sum, plan) => sum + (plan.uncommitted?.untracked ?? 0), 0),
    added: removable.reduce((sum, plan) => sum + (plan.lines?.added ?? 0), 0),
    removed: removable.reduce((sum, plan) => sum + (plan.lines?.removed ?? 0), 0),
    reclaimableBytes: removable.reduce((sum, plan) => sum + (plan.reclaimableBytes ?? 0), 0),
  };
}

/** Uncommitted line movement of one worktree: the sum of its tracked diff against HEAD. */
async function uncommittedLines(
  git: GitOps,
  worktreePath: string,
): Promise<{ added: number; removed: number } | undefined> {
  try {
    const result = await git.runGit(worktreePath, ["diff", "--numstat", "HEAD"], {
      allowFailure: true,
    });
    if (result.code !== 0) return undefined;
    let added = 0;
    let removed = 0;
    for (const line of result.stdout.split("\n")) {
      const [a, r] = line.split("\t");
      if (a === undefined || r === undefined) continue;
      const plus = Number(a);
      const minus = Number(r);
      if (Number.isFinite(plus)) added += plus;
      if (Number.isFinite(minus)) removed += minus;
    }
    return { added, removed };
  } catch {
    return undefined;
  }
}
