import { getLease, isOwnerAlive, isProcessAlive } from "../registry/index.ts";
import type { WorkspaceId, WorkspaceRecord } from "../types.ts";
import { type LifecycleEnv, repoScope, workspaceScope } from "./env.ts";
import type { WorkspaceBlocker } from "./errors.ts";

/** A child workspace that still owns an active delegation attempt. */
export function isActiveChild(workspace: WorkspaceRecord): boolean {
  return (
    workspace.kind !== "root" &&
    workspace.creationState === "created" &&
    (workspace.lifecycle === "provisional" || workspace.lifecycle === "active")
  );
}

/** Integration states that still hold a retained result or decision open. */
export const UNSETTLED_INTEGRATION_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "integrating",
  "conflict",
  "failed",
]);

function pendingIntegrationCount(env: LifecycleEnv, workspaceId: WorkspaceId): number {
  return env.registry.integrations
    .listForWorkspace(workspaceId)
    .filter((integration) => UNSETTLED_INTEGRATION_STATUSES.has(integration.status)).length;
}

/** Whether a live lease, or one whose liveness cannot be verified, owns the workspace. */
export function leaseBlocker(env: LifecycleEnv, workspaceId: WorkspaceId): WorkspaceBlocker | null {
  const lease = getLease(workspaceId, { dbPath: env.registry.dbPath });
  if (lease === null) return null;
  const alive = isOwnerAlive({ pid: lease.ownerPid, startMarker: lease.ownerStartMarker });
  if (alive && lease.ownerStartMarker !== null) {
    return {
      code: "active-lease",
      detail: `leased by session ${lease.ownerSessionId} (pid ${lease.ownerPid})`,
    };
  }
  if (alive || (lease.ownerPid > 0 && isProcessAlive(lease.ownerPid))) {
    return {
      code: "unknown-process-state",
      detail: `the owner of the lease (pid ${lease.ownerPid}) cannot be verified`,
    };
  }
  return null;
}

/** Whether an externally moved worktree of this workspace waits for user confirmation. */
export function hasUnresolvedReconciliation(
  env: LifecycleEnv,
  workspace: WorkspaceRecord,
): boolean {
  const entries = env.registry.journal
    .listIncomplete(repoScope(workspace.repositoryId))
    .filter((entry) => {
      if (entry.operation !== "workspace_external_move") return false;
      const payload = entry.payload as { workspaceId?: unknown } | null;
      return payload?.workspaceId === workspace.id;
    });
  if (entries.length > 0) return true;
  return env.registry.journal.listIncomplete(workspaceScope(workspace.id)).length > 0;
}

export interface BlockerOptions {
  /** Skip the workspace's own pending move (the relocation that resolves it). */
  ignorePendingMove?: boolean;
  /** Force close cascades and force-removes the children instead of blocking on them. */
  ignoreActiveChildren?: boolean;
  /** Force close discards retained integrations instead of leaving them pending. */
  ignorePendingIntegrations?: boolean;
}

/**
 * Structural preconditions shared by suspend, archive and removal: provenance, leases, active
 * children, pending integrations, a recorded pending move and unresolved reconciliation.
 */
export function structuralBlockers(
  env: LifecycleEnv,
  workspace: WorkspaceRecord,
  options: BlockerOptions = {},
): WorkspaceBlocker[] {
  const blockers: WorkspaceBlocker[] = [];
  // A worktree this plugin did not create (registered for delegation, or adopted) is never
  // renamed, relocated, suspended, archived or removed by it: the user owns that checkout.
  if (workspace.provenance === "external") {
    blockers.push({
      code: "provenance:external",
      detail:
        "an external worktree is registered for delegation only; it is never renamed, relocated, suspended, archived or removed by this plugin",
    });
  }
  const lease = leaseBlocker(env, workspace.id);
  if (lease !== null) blockers.push(lease);

  const children = env.registry.workspaces
    .list({ parentWorkspaceId: workspace.id })
    .filter(isActiveChild);
  if (!options.ignoreActiveChildren && children.length > 0) {
    blockers.push({
      code: "active-children",
      detail: `${children.length} active child workspace(s)`,
    });
  }

  const integrations = pendingIntegrationCount(env, workspace.id);
  if (!options.ignorePendingIntegrations && integrations > 0) {
    blockers.push({
      code: "pending-integration",
      detail: `${integrations} pending or undecided integration(s)`,
    });
  }

  if (!options.ignorePendingMove && workspace.pendingMove !== null) {
    blockers.push({
      code: "pending-move",
      detail: `relocation to ${workspace.pendingMove.toPath} is pending`,
    });
  }

  if (hasUnresolvedReconciliation(env, workspace)) {
    blockers.push({
      code: "unresolved-reconciliation",
      detail: "the workspace has an unresolved reconciliation",
    });
  }

  return blockers;
}
