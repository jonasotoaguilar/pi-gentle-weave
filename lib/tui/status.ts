/**
 * Workspace status shown by the manager (PRD 4.6).
 *
 * Active means an identified ongoing managed work item, including manually created workspaces.
 * Provisional is legacy-only: a root recorded provisionally by an older build, with no established
 * identity yet. Nothing creates one any more, but such rows stay readable and filterable until
 * they are named from an ODD or cleaned up. Archived and missing workspaces are recovery states
 * and never enter the three-state filter.
 */

import type { WorkspaceRecord } from "../types.ts";
import { type ManagerStatus, STATUS_FILTERS, type StatusFilter } from "./types.ts";

/**
 * Whether a workspace carries a work identity. Provenance `manual`/`external` is identity in
 * itself; delegation children (lifecycle `provisional` by design) are Active here.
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
