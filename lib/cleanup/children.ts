/**
 * Subagent worktree cascade and orphan detection (S14, S14b; amends PRD 4.5.1).
 *
 * Worker and verify worktrees are not root workspaces, so the ordinary cleanup never
 * looked at them and they piled up until someone removed them by hand. This module answers one
 * question per child worktree: may it go, and if not, why. The answer fails closed.
 *
 * A child is removable only when everything that could still need it is settled:
 *
 * - its delegation exists and its integration is `merged`, `discarded` or `not_applicable`;
 * - the agent is not queued or running;
 * - no writer lease is held on it;
 * - it is not the workspace the current session is bound to.
 *
 * A child whose parent workspace, or whose delegation, is gone is an orphan. Orphans follow the
 * same rule: a delegation that no longer exists means the changes cannot be verified, so the child
 * is listed and protected rather than guessed at. Nothing here removes anything, and nothing infers
 * ownership from a path, a name or a prefix: the registry is the only source.
 */

import type { Registry } from "../registry/index.ts";
import { getLease } from "../registry/index.ts";
import type { IntegrationStatus, WorkspaceId, WorkspaceRecord } from "../types.ts";
import { canonicalPath } from "./env.ts";
import { measureWorkspaceBytes } from "./measure.ts";

/** Integration states that leave nothing waiting to be applied to the parent. */
const SETTLED: readonly IntegrationStatus[] = ["merged", "discarded", "not_applicable"];

/** Execution states of an agent that is still using its worktree. */
const IN_FLIGHT: readonly string[] = ["queued", "running"];

/** One child worktree, as the preview shows it and the execution may remove it. */
export interface ChildPlan {
  workspaceId: WorkspaceId;
  displayName: string;
  path: string;
  /** `worker` or `verify`; a child is never a root workspace. */
  role: string;
  parentWorkspaceId: WorkspaceId | null;
  parentDisplayName: string | null;
  delegationId: string | null;
  integrationStatus: IntegrationStatus | null;
  /** The parent workspace or the delegation is gone: nobody owns this worktree any more. */
  orphan: boolean;
  removable: boolean;
  /** Machine-readable protection reasons; empty when removable. */
  reasons: string[];
  /** Bytes the removal would release, null when not reliably measurable. */
  reclaimableBytes: number | null;
}

export interface ChildPlansInput {
  registry: Registry;
  repositoryId: string;
  currentWorkspaceId: WorkspaceId | null;
  /** `force` also removes children whose changes/integration are still open. */
  mode?: "clean" | "force" | undefined;
  /** Shared inode set of the repository, so a shared resource is never double-counted. */
  counted: Set<string> | null;
  /** Canonical child worktree paths holding a live Pi session; never removable, even in force. */
  liveSessionPaths?: readonly string[] | undefined;
}

/** Every worker and verify worktree of the repository, with its removal verdict. */
export async function childPlans(input: ChildPlansInput): Promise<ChildPlan[]> {
  const { registry, repositoryId } = input;
  const workspaces = [
    ...registry.workspaces.list({ repositoryId, kind: "worker" }),
    ...registry.workspaces.list({ repositoryId, kind: "verify" }),
  ].sort((a, b) => a.path.localeCompare(b.path));

  const plans: ChildPlan[] = [];
  for (const workspace of workspaces) {
    plans.push(await childPlan(input, workspace));
  }
  return plans;
}

async function childPlan(input: ChildPlansInput, workspace: WorkspaceRecord): Promise<ChildPlan> {
  const { registry, currentWorkspaceId } = input;
  const force = input.mode === "force";
  const delegation = registry.delegations.list({ childWorkspaceId: workspace.id }).at(-1) ?? null;
  const parentId = delegation?.parentWorkspaceId ?? workspace.parentWorkspaceId;
  const parent = parentId === null ? null : registry.workspaces.get(parentId);
  const orphan =
    delegation === null ||
    parent === null ||
    parent.lifecycle === "archived" ||
    parent.lifecycle === "missing";

  const reasons: string[] = [];
  const liveSessions = new Set<string>();
  for (const path of input.liveSessionPaths ?? []) liveSessions.add(await canonicalPath(path));
  if (liveSessions.size > 0 && liveSessions.has(await canonicalPath(workspace.path))) {
    reasons.push("an open session is working there");
  }
  if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
    reasons.push(`it is already ${workspace.lifecycle}: there is no directory left to remove`);
  }
  if (currentWorkspaceId !== null && workspace.id === currentWorkspaceId) {
    reasons.push("it is the workspace the current session is bound to");
  }
  if (!force) {
    if (delegation === null) {
      reasons.push(
        "no delegation record names it, so its changes cannot be verified; inspect the directory and remove it by hand",
      );
    } else {
      if (!SETTLED.includes(delegation.integrationStatus)) {
        reasons.push(
          `its changes are ${delegation.integrationStatus}, so they are not resolved yet`,
        );
      }
      if (IN_FLIGHT.includes(delegation.executionStatus)) {
        reasons.push(`its agent is still ${delegation.executionStatus}`);
      }
    }
    const lease = getLease(workspace.id, { dbPath: registry.dbPath });
    if (lease !== null) {
      reasons.push(
        `a writer lease is held by session ${lease.ownerSessionId} (pid ${lease.ownerPid})`,
      );
    }
  }

  const removable = reasons.length === 0;
  return {
    workspaceId: workspace.id,
    displayName: workspace.displayName,
    path: workspace.path,
    role: workspace.kind,
    parentWorkspaceId: parentId,
    parentDisplayName: parent?.displayName ?? null,
    delegationId: delegation?.id ?? null,
    integrationStatus: delegation?.integrationStatus ?? null,
    orphan,
    removable,
    reasons,
    reclaimableBytes: removable
      ? await measureWorkspaceBytes(workspace.path, input.counted ?? new Set())
      : null,
  };
}

export interface ChildTotals {
  total: number;
  removable: number;
  protected: number;
  orphan: number;
  reclaimableBytes: number | null;
}

/** The breakdown the preview and the confirmation show. */
export function childTotals(plans: readonly ChildPlan[]): ChildTotals {
  const removable = plans.filter((plan) => plan.removable);
  const measured = removable.filter((plan) => plan.reclaimableBytes !== null);
  return {
    total: plans.length,
    removable: removable.length,
    protected: plans.length - removable.length,
    orphan: plans.filter((plan) => plan.orphan).length,
    reclaimableBytes:
      measured.length === removable.length && removable.length > 0
        ? measured.reduce((sum, plan) => sum + (plan.reclaimableBytes ?? 0), 0)
        : null,
  };
}

/** One line per role and state, with the parent it belongs to, for the confirmation. */
export function describeChildBreakdown(plans: readonly ChildPlan[]): string {
  if (plans.length === 0) return "subagent worktrees: none";
  const groups = new Map<string, number>();
  for (const plan of plans) {
    const state = plan.orphan ? "orphan" : (plan.integrationStatus ?? "unknown");
    const key = `${plan.role} · ${state} · parent ${plan.parentDisplayName ?? "gone"}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const detail = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => `${key}: ${count}`)
    .join("; ");
  return `subagent worktrees: ${detail}`;
}
