/**
 * First ODD binding and one-time naming (PRD 4.3).
 *
 * `classifyOddEvent` is the only gate: reading, listing, an inherited document and an unconfirmed
 * edit never bind. The first qualifying event establishes the primary ODD exactly once and derives
 * the workspace name once; later ODDs are only associated. An ODD owned by another workspace is
 * never migrated, duplicated or silently routed.
 */

import { WorkspaceNotFoundError } from "../lifecycle/index.ts";
import { resolveWorkspaceName } from "../naming/index.ts";
import { canonicalOddPath, classifyOddEvent, type OddEvent } from "../odd/index.ts";
import type { Registry } from "../registry/index.ts";
import type { OddRef, WorkspaceId, WorkspaceRecord } from "../types.ts";

export type BindOddAction = "bound-primary" | "associated" | "ignored" | "offer-switch";

export interface BindOddInput {
  workspaceId: WorkspaceId;
  /** Repository-relative ODD path reported by the lifecycle/task metadata. */
  oddPath: string;
  event: OddEvent;
  registry: Registry;
  /** ODD title when the caller already parsed it; the file name is used otherwise. */
  oddTitle?: string | null;
}

export interface BindOddResult {
  action: BindOddAction;
  workspaceId: WorkspaceId;
  /** Canonical repository-relative ODD path, null when the event did not qualify. */
  oddPath: string | null;
  primaryOdd: OddRef | null;
  activeOdd: string | null;
  /** Workspace that already owns the ODD (offer-switch only). */
  ownedBy?: WorkspaceId;
  requiresConfirmation: boolean;
  reason: string;
}

export function bindOdd(input: BindOddInput): BindOddResult {
  const workspace = input.registry.workspaces.get(input.workspaceId);
  if (workspace === null) throw new WorkspaceNotFoundError(input.workspaceId);

  if (!classifyOddEvent(input.event).qualifying) {
    return {
      action: "ignored",
      workspaceId: workspace.id,
      oddPath: null,
      primaryOdd: workspace.primaryOdd,
      activeOdd: workspace.activeOdd,
      requiresConfirmation: false,
      reason: `a "${input.event.kind}" event does not establish ODD ownership, so nothing was bound`,
    };
  }

  const oddPath = canonicalOddPath(input.oddPath);
  const owner = oddOwner(input.registry, workspace, oddPath);
  if (owner !== null) {
    return {
      action: "offer-switch",
      workspaceId: workspace.id,
      oddPath,
      primaryOdd: workspace.primaryOdd,
      activeOdd: workspace.activeOdd,
      ownedBy: owner.id,
      requiresConfirmation: true,
      reason: `${oddPath} already belongs to workspace ${owner.displayName} (${owner.id}); switch to that workspace instead of migrating work`,
    };
  }

  if (workspace.primaryOdd === null) {
    return bindPrimary(workspace, oddPath, input);
  }

  const known =
    workspace.primaryOdd.path === oddPath ||
    workspace.associatedOdds.some((odd) => odd.path === oddPath);
  const associatedOdds = known
    ? workspace.associatedOdds
    : [...workspace.associatedOdds, { path: oddPath, aliases: [] }];
  const updated = input.registry.workspaces.setOdd(workspace.id, {
    associatedOdds,
    activeOdd: oddPath,
  });
  return {
    action: "associated",
    workspaceId: updated.id,
    oddPath,
    primaryOdd: updated.primaryOdd,
    activeOdd: updated.activeOdd,
    requiresConfirmation: false,
    reason: `${oddPath} is associated with workspace ${updated.displayName} without renaming or moving it`,
  };
}

function bindPrimary(
  workspace: WorkspaceRecord,
  oddPath: string,
  input: BindOddInput,
): BindOddResult {
  const primaryOdd: OddRef = { path: oddPath, aliases: [] };
  let updated = input.registry.workspaces.setOdd(workspace.id, { primaryOdd, activeOdd: oddPath });

  // Automatic naming is derived from the ODD exactly once, here, and never by an LLM call.
  if (updated.namingSource === "provisional") {
    const resolved = resolveWorkspaceName({
      odd: { path: oddPath, title: input.oddTitle ?? null },
      current: { displayName: updated.displayName, namingSource: updated.namingSource },
    });
    if (resolved.source === "odd" && resolved.changed) {
      updated = input.registry.workspaces.rename(updated.id, resolved.name, "odd");
    }
  }

  return {
    action: "bound-primary",
    workspaceId: updated.id,
    oddPath,
    primaryOdd: updated.primaryOdd,
    activeOdd: updated.activeOdd,
    requiresConfirmation: false,
    reason: `the first confirmed ODD event establishes ${oddPath} as the primary ODD of workspace ${updated.displayName}`,
  };
}

/**
 * The root workspace that owns an ODD (primary path, alias, active or associated ODD), or null.
 * Ownership is never inferred from a path alone, and a delegation child never owns an ODD. The
 * owner may be archived or missing: that is a reason to offer a restore, not to create a duplicate.
 */
export function findOddOwner(
  registry: Registry,
  repositoryId: string,
  oddPath: string,
  excludeWorkspaceId?: WorkspaceId,
): WorkspaceRecord | null {
  for (const candidate of registry.workspaces.list({ repositoryId, kind: "root" })) {
    if (candidate.id === excludeWorkspaceId) continue;
    if (ownsOdd(candidate, oddPath)) return candidate;
  }
  return null;
}

/** Workspace that already owns the ODD, or null. */
function oddOwner(
  registry: Registry,
  workspace: WorkspaceRecord,
  oddPath: string,
): WorkspaceRecord | null {
  return findOddOwner(registry, workspace.repositoryId, oddPath, workspace.id);
}

function ownsOdd(workspace: WorkspaceRecord, oddPath: string): boolean {
  if (workspace.primaryOdd !== null) {
    if (workspace.primaryOdd.path === oddPath) return true;
    if (workspace.primaryOdd.aliases.includes(oddPath)) return true;
  }
  if (workspace.activeOdd === oddPath) return true;
  return workspace.associatedOdds.some(
    (odd) => odd.path === oddPath || odd.aliases.includes(oddPath),
  );
}
