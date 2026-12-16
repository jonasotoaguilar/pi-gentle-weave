/**
 * Session routing (PRD 4.2).
 *
 * A conversation is routed before any tool executes: an existing association wins while its
 * workspace still exists, a moved or missing workspace is rebound to the next safe target, a
 * session without an association gets a new workspace, and every ambiguous identity stops at
 * `blocked`. The decision is pure, so the caller performs the explicit action itself; the primary
 * checkout is never a silent destination.
 */

import type { WorkspaceConfig } from "../config.ts";
import { listWorktrees } from "../git/index.ts";
import type { Registry } from "../registry/index.ts";
import type { SessionId, WorkspaceId, WorkspaceRecord } from "../types.ts";
import { canonicalPath, containsPath, pathExists } from "./paths.ts";

export type SessionRouteAction = "bound" | "rebind" | "new-workspace" | "blocked";

/** Where a rebind takes the conversation. */
export interface SessionRecoveryTarget {
  /**
   * "workspace" reuses the same workspace at its discovered path; "recovered-workspace" builds a
   * new workspace from the recorded branch and revision.
   */
  kind: "workspace" | "recovered-workspace";
  workspaceId: WorkspaceId | null;
  /** Path recorded or discovered for the workspace. */
  path: string | null;
  branch: string | null;
  revision: string | null;
  detail: string;
}

export interface SessionRoute {
  action: SessionRouteAction;
  workspaceId?: WorkspaceId;
  reason: string;
  requiresConfirmation: boolean;
  /** Association target the decision examined, when the session had one. */
  previousWorkspaceId?: WorkspaceId;
  recovery?: SessionRecoveryTarget;
}

export interface SessionRouteInput {
  sessionId: SessionId;
  /** Directory the session was opened in: the primary checkout, a workspace or anywhere else. */
  sessionCwd: string;
  /** Repository the session belongs to, usually its primary checkout. */
  repoPath: string;
  registry: Registry;
  config: WorkspaceConfig;
}

interface WorktreeFacts {
  /** Primary checkout path, never a routing destination. */
  primary: string | null;
  entries: { path: string; adminDir: string | null }[];
}

export async function routeSession(input: SessionRouteInput): Promise<SessionRoute> {
  if (!input.config.enabled) {
    return {
      action: "blocked",
      reason: "workspace isolation is disabled, so the session cannot be routed safely",
      requiresConfirmation: false,
    };
  }

  const facts = await worktreeFacts(input);
  const current = input.registry.associations.listForSession(input.sessionId).at(-1) ?? null;
  if (current === null) return newWorkspaceRoute(input, facts);

  const workspace = input.registry.workspaces.get(current.workspaceId);
  if (workspace === null) {
    return {
      action: "blocked",
      reason: `the session is associated with workspace ${current.workspaceId}, which is no longer registered`,
      requiresConfirmation: true,
      previousWorkspaceId: current.workspaceId,
    };
  }

  const recordedPath = await canonicalPath(workspace.path);
  if (facts.primary !== null && recordedPath === facts.primary) {
    return {
      action: "blocked",
      reason: `the session is associated with the protected primary checkout at ${workspace.path}`,
      requiresConfirmation: true,
      previousWorkspaceId: workspace.id,
    };
  }

  // A closed workspace keeps its record, ODD and sessions: resuming it is blocked until the
  // worktree is restored, never silently missing or orphaned.
  if (workspace.closed) {
    return {
      action: "blocked",
      reason: `workspace ${workspace.displayName} (${workspace.id}) is closed; restore it from /workspace before resuming this conversation`,
      requiresConfirmation: true,
      previousWorkspaceId: workspace.id,
    };
  }

  // An archived workspace is history, not a live directory: recover a new workspace from it.
  if (workspace.lifecycle === "archived") {
    return recoverRoute(
      workspace,
      `workspace ${workspace.displayName} (${workspace.id}) is archived`,
    );
  }

  // A missing workspace is never bound to a new directory just because one exists at its old
  // path: recover from the recorded branch and revision like an archived one.
  if (workspace.lifecycle === "missing") {
    return recoverRoute(
      workspace,
      `workspace ${workspace.displayName} (${workspace.id}) is missing`,
    );
  }

  const entry = facts.entries.find((candidate) => candidate.path === recordedPath);
  if (entry !== undefined) {
    if (
      workspace.gitAdminDir !== null &&
      entry.adminDir !== null &&
      entry.adminDir !== workspace.gitAdminDir
    ) {
      return {
        action: "blocked",
        reason: `the directory ${workspace.path} now holds the Git identity of a different worktree`,
        requiresConfirmation: true,
        previousWorkspaceId: workspace.id,
      };
    }
    return {
      action: "bound",
      workspaceId: workspace.id,
      reason: `the session is associated with workspace ${workspace.displayName} at ${workspace.path}`,
      requiresConfirmation: false,
    };
  }

  if (await pathExists(workspace.path)) {
    return {
      action: "blocked",
      reason: `the recorded directory ${workspace.path} is not a worktree of this repository any more`,
      requiresConfirmation: true,
      previousWorkspaceId: workspace.id,
    };
  }

  const moved =
    workspace.gitAdminDir === null
      ? undefined
      : facts.entries.find(
          (candidate) =>
            candidate.adminDir !== null && candidate.adminDir === workspace.gitAdminDir,
        );
  if (moved !== undefined) {
    if (facts.primary !== null && moved.path === facts.primary) {
      return {
        action: "blocked",
        reason: `workspace ${workspace.displayName} was moved onto the protected primary checkout`,
        requiresConfirmation: true,
        previousWorkspaceId: workspace.id,
      };
    }
    return {
      action: "rebind",
      workspaceId: workspace.id,
      reason: `workspace ${workspace.displayName} moved from ${workspace.path} to ${moved.path}`,
      requiresConfirmation: true,
      previousWorkspaceId: workspace.id,
      recovery: {
        kind: "workspace",
        workspaceId: workspace.id,
        path: moved.path,
        branch: workspace.branch,
        revision: workspace.recoveryRevision ?? workspace.baseRevision,
        detail: `reuse workspace ${workspace.id} at its discovered path`,
      },
    };
  }

  return recoverRoute(workspace, `the workspace directory ${workspace.path} is missing`, "missing");
}

function recoverRoute(workspace: WorkspaceRecord, situation: string, keyword = ""): SessionRoute {
  const revision = workspace.recoveryRevision ?? workspace.baseRevision;
  if (workspace.branch === null && revision === null) {
    return {
      action: "blocked",
      reason: `${situation} and no recoverable branch or revision was recorded for it`,
      requiresConfirmation: true,
      previousWorkspaceId: workspace.id,
    };
  }
  const suffix = keyword === "" ? "" : ` ${keyword}`;
  return {
    action: "rebind",
    reason: `${situation}, so a workspace is recovered from its recorded state instead${suffix}`,
    requiresConfirmation: true,
    previousWorkspaceId: workspace.id,
    recovery: {
      kind: "recovered-workspace",
      workspaceId: null,
      path: workspace.path,
      branch: workspace.branch,
      revision,
      detail: `create a new workspace from ${workspace.branch ?? "the recorded revision"} at ${revision ?? "the recorded revision"}`,
    },
  };
}

async function newWorkspaceRoute(
  input: SessionRouteInput,
  facts: WorktreeFacts,
): Promise<SessionRoute> {
  const cwd = await canonicalPath(input.sessionCwd);
  const reusable = facts.entries.find(
    (entry) => entry.adminDir !== null && containsPath(entry.path, cwd),
  );
  if (reusable !== undefined) {
    for (const candidate of input.registry.workspaces.list({ kind: "root" })) {
      if (!workspaceIsLive(candidate)) continue;
      if ((await canonicalPath(candidate.path)) !== reusable.path) continue;
      return {
        action: "new-workspace",
        workspaceId: candidate.id,
        reason: `the session starts inside managed workspace ${candidate.displayName}, which is reused`,
        requiresConfirmation: false,
      };
    }
  }
  return {
    action: "new-workspace",
    reason:
      "the session has no workspace association; the primary checkout cannot host agent execution, " +
      "so write an ODD under odd/tasks/ to create or reuse its workspace, or open /workspace to choose one",
    requiresConfirmation: false,
  };
}

function workspaceIsLive(workspace: WorkspaceRecord): boolean {
  return workspace.lifecycle !== "archived" && workspace.lifecycle !== "missing";
}

async function worktreeFacts(input: SessionRouteInput): Promise<WorktreeFacts> {
  let entries: { path: string; adminDir: string | null }[];
  try {
    entries = (await listWorktrees(input.repoPath)).map((entry) => ({
      path: entry.path,
      adminDir: entry.adminDir,
    }));
  } catch {
    entries = [];
  }
  const primary = entries.find((entry) => entry.adminDir === null)?.path ?? null;
  return { primary, entries };
}
