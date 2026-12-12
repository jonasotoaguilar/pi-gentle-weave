/**
 * Workspace status shown by the manager (PRD 4.6).
 *
 * Active means an identified ongoing managed work item, including manually created workspaces.
 * Provisional means an automatically created root workspace that has no established identity yet.
 * A manually created unnamed workspace is protected by its provenance and is Active. Archived and
 * missing workspaces are recovery states and never enter the three-state filter.
 */

import type { WorkspaceRecord } from "../../core/types.ts";
import { type ManagerStatus, STATUS_FILTERS, type StatusFilter } from "./types.ts";

/**
 * Whether a workspace carries a work identity. Provenance `manual`/`external` is identity in
 * itself: manual creations are never provisional even before a name or ODD exists.
 */
export function hasWorkIdentity(workspace: WorkspaceRecord): boolean {
  return (
    workspace.provenance !== "automatic" ||
    workspace.namingSource !== "provisional" ||
    workspace.primaryOdd !== null ||
    workspace.activeOdd !== null
  );
}

export function workspaceStatus(workspace: WorkspaceRecord): ManagerStatus {
  switch (workspace.lifecycle) {
    case "archived":
      return "archived";
    case "missing":
      return "missing";
    case "suspended":
      return "suspended";
    case "active":
      return "active";
    case "provisional":
      return hasWorkIdentity(workspace) ? "active" : "provisional";
  }
}

export function nextStatusFilter(filter: StatusFilter): StatusFilter {
  const index = STATUS_FILTERS.indexOf(filter);
  return STATUS_FILTERS[(index + 1) % STATUS_FILTERS.length] ?? "active";
}

export function matchesStatusFilter(status: ManagerStatus, filter: StatusFilter): boolean {
  return status === filter;
}
