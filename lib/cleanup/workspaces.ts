/**
 * Cleanup of managed root worktrees (S13).
 *
 * Two modes decide who may go:
 * - `clean` removes only a worktree with nothing uncommitted and nothing protected by children or
 *   pending integrations: the branch keeps every commit, so nothing a person wrote is lost.
 * - `force` also removes a worktree with uncommitted changes, isolated children and pending
 *   integrations, and the preview states exactly what that would cost.
 *
 * Sessions do not protect a worktree and are not deleted with it: the conversations keep their
 * records and associations under the closed workspace. A live writer lease still protects it, the
 * bound workspace is never a candidate, and the branch is always kept.
 */

import { existsSync } from "node:fs";
import type { GitOps } from "../lifecycle/index.ts";
import { inspectWorkspaceLoss, type WorkspaceLossReport } from "../lifecycle/index.ts";
import { collectWorkState } from "../lifecycle/workstate.ts";
import type { Registry } from "../registry/index.ts";
import { getLease, isOwnerAlive } from "../registry/index.ts";
import type { WorkspaceId, WorkspaceRecord } from "../types.ts";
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
  /** Exact loss breakdown of this row (dirty/untracked, commits, children, integrations). */
  loss: WorkspaceLossReport;
  /** Count of paths that would be discarded, kept top-level for the confirmation. */
  dirtyFiles: number;
  /** Count of untracked paths that would be discarded. */
  untrackedFiles: number;
  /** Commits reachable from HEAD but not from the workspace base. */
  uniqueCommits: number;
  /** Isolated child workspaces this row would cascade-remove. */
  isolatedChildren: number;
  /** Retained integrations still pending/integrating/conflict/failed. */
  pendingIntegrations: number;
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
  /** Canonical worktree directories holding a live Pi session; never removable, even in force. */
  liveSessionPaths?: readonly string[] | undefined;
}

function hasUnresolvedReconciliation(registry: Registry, workspace: WorkspaceRecord): boolean {
  if (registry.journal.listIncomplete(`workspace:${workspace.id}`).length > 0) return true;
  return registry.journal.listIncomplete(`repo:${workspace.repositoryId}`).some((entry) => {
    if (entry.operation !== "workspace_external_move") return false;
    const payload = entry.payload as { workspaceId?: unknown } | null;
    return payload?.workspaceId === workspace.id;
  });
}

function emptyLoss(
  workspaceId: WorkspaceId,
  displayName: string,
  path: string,
  branch: string | null,
): WorkspaceLossReport {
  return {
    workspaceId,
    displayName,
    path,
    branch,
    readable: true,
    dirty: false,
    untracked: false,
    conflicted: false,
    dirtyFiles: 0,
    dirtyCount: 0,
    untrackedFiles: 0,
    untrackedCount: 0,
    modifiedFiles: 0,
    conflictedFiles: 0,
    paths: [],
    notBackedUpFiles: 0,
    notBackedUp: [],
    uniqueCommits: 0,
    isolatedChildren: 0,
    isolatedChildIds: [],
    pendingIntegrations: 0,
    pendingIntegrationIds: [],
    hasLoss: false,
  };
}

/** Root worktrees of one repository, each with its removal verdict for the chosen mode. */
export async function workspacePlans(input: WorkspacePlansInput): Promise<WorkspacePlan[]> {
  const plans: WorkspacePlan[] = [];
  const workspaces = input.registry.workspaces
    .list({ repositoryId: input.repositoryId, kind: "root" })
    .filter((workspace) => workspace.lifecycle !== "archived" && workspace.lifecycle !== "missing")
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  const wanted = input.only === undefined ? null : new Set(input.only);
  const liveSessions = new Set<string>();
  for (const path of input.liveSessionPaths ?? []) liveSessions.add(await canonicalPath(path));
  for (const workspace of workspaces) {
    if (wanted !== null && !wanted.has(workspace.id)) continue;
    if (!existsSync(workspace.path)) continue;
    const liveSession =
      liveSessions.size > 0 && liveSessions.has(await canonicalPath(workspace.path));
    let liveChild = false;
    if (!liveSession && liveSessions.size > 0) {
      for (const child of input.registry.workspaces.list({ parentWorkspaceId: workspace.id })) {
        if (liveSessions.has(await canonicalPath(child.path))) {
          liveChild = true;
          break;
        }
      }
    }
    const reasons = reasonsFor(workspace, input, null, liveSession, liveChild);
    const loss = await inspectWorkspaceLoss({
      registry: input.registry,
      workspaceId: workspace.id,
      git: input.git,
    });
    if (!loss.readable) reasons.push("work state unknown");
    if (input.mode === "clean") reasons.push(...cleanupLossReasons(loss));

    const dirty = loss.dirty || loss.untracked || loss.conflicted;
    const plan: WorkspacePlan = {
      workspaceId: workspace.id,
      displayName: workspace.displayName,
      path: workspace.path,
      branch: workspace.branch,
      lifecycle: workspace.lifecycle,
      dirty,
      uncommitted: { modified: loss.dirtyFiles, untracked: loss.untrackedFiles },
      loss,
      dirtyFiles: loss.dirtyFiles,
      untrackedFiles: loss.untrackedFiles,
      uniqueCommits: loss.uniqueCommits,
      isolatedChildren: loss.isolatedChildren,
      pendingIntegrations: loss.pendingIntegrations,
      lines: await uncommittedLines(input.git, workspace.path),
      reclaimableBytes: reasons.length === 0 ? await measureWorkspaceBytes(workspace.path) : null,
      removable: reasons.length === 0,
      reasons,
    };
    plans.push(plan);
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
      if (liveSessions.size > 0 && liveSessions.has(await canonicalPath(path))) {
        reasons.push("an open session is working there");
      }
      let dirty = false;
      let uncommitted: WorkspacePlan["uncommitted"] = null;
      let lines: WorkspacePlan["lines"];
      const loss = emptyLoss(
        `unmanaged:${path}`,
        worktree.branch ?? path,
        path,
        worktree.branch ?? null,
      );
      try {
        const state = await collectWorkState(input.git, path, null);
        dirty = state.dirty || state.untracked || state.conflicted;
        uncommitted = { modified: state.paths.length, untracked: state.untracked ? 1 : 0 };
        lines = await uncommittedLines(input.git, path);
        loss.readable = true;
        loss.dirty = state.dirty || state.untracked || state.conflicted;
        loss.untracked = state.untracked;
        loss.conflicted = state.conflicted;
        loss.dirtyFiles = state.paths.length;
        loss.dirtyCount = state.paths.length;
        loss.modifiedFiles = state.paths.length;
        loss.paths = state.paths;
        loss.notBackedUp = state.notBackedUp;
        loss.notBackedUpFiles = state.notBackedUp.length;
        loss.uniqueCommits = Math.max(state.uniqueCommits, 0);
        loss.hasLoss = dirty || state.notBackedUp.length > 0;
      } catch {
        reasons.push("work state unknown");
        loss.readable = false;
      }
      if (dirty && input.mode === "clean") reasons.push("uncommitted changes");
      if (input.mode === "clean" && loss.notBackedUpFiles > 0) {
        reasons.push("ignored local artifacts not backed up");
      }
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
        loss,
        dirtyFiles: loss.dirtyFiles,
        untrackedFiles: loss.untrackedFiles,
        uniqueCommits: loss.uniqueCommits,
        isolatedChildren: 0,
        pendingIntegrations: 0,
        lines,
        reclaimableBytes,
        removable: reasons.length === 0,
        reasons,
      });
    }
  }
  return plans;
}

function reasonsFor(
  workspace: WorkspaceRecord,
  input: WorkspacePlansInput,
  loss: WorkspaceLossReport | null,
  liveSession = false,
  liveChild = false,
): string[] {
  const reasons: string[] = [];
  if (workspace.id === input.currentWorkspaceId) reasons.push("current workspace");
  if (liveSession) reasons.push("an open session is working there");
  if (liveChild) reasons.push("an open session is working in an isolated child worktree");
  if (leaseAlive(input.registry, workspace.id)) reasons.push("active lease");
  if (workspace.provenance === "external") {
    reasons.push("external worktree (created outside this plugin)");
  }
  if (workspace.pendingMove !== null) reasons.push("pending move");
  if (hasUnresolvedReconciliation(input.registry, workspace)) {
    reasons.push("unresolved reconciliation");
  }
  if (loss === null) return reasons;
  return reasons;
}

function cleanupLossReasons(loss: WorkspaceLossReport): string[] {
  const reasons: string[] = [];
  if (loss.dirty || loss.untracked || loss.conflicted) reasons.push("uncommitted changes");
  if (loss.notBackedUpFiles > 0) reasons.push("ignored local artifacts not backed up");
  if (loss.isolatedChildren > 0) reasons.push("active child workspaces");
  if (loss.pendingIntegrations > 0) reasons.push("pending integrations");
  return reasons;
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
  /** Unique commits on removable worktree branches (branches are kept). */
  uniqueCommits: number;
  /** Isolated children cascade-removed with removable workspaces. */
  isolatedChildren: number;
  /** Retained integrations discarded with removable workspaces. */
  pendingIntegrations: number;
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
    uniqueCommits: removable.reduce((sum, plan) => sum + plan.uniqueCommits, 0),
    isolatedChildren: removable.reduce((sum, plan) => sum + plan.isolatedChildren, 0),
    pendingIntegrations: removable.reduce((sum, plan) => sum + plan.pendingIntegrations, 0),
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
