/**
 * Workspace status and tab membership shown by the manager (PRD 4.6).
 *
 * Active means a managed work item that is not paused, including manually created workspaces and
 * the temporary children of a delegation. Archived and missing are recovery states and share one
 * tab.
 */

import type { WorkspaceRecord } from "../types.ts";
import type { ManagerStatus, Tab } from "./types.ts";

export function workspaceStatus(workspace: WorkspaceRecord): ManagerStatus {
  switch (workspace.lifecycle) {
    case "archived":
      return "archived";
    case "missing":
      return "missing";
    case "suspended":
      return "suspended";
    case "active":
    case "provisional":
      return "active";
  }
}

/** The tab a workspace belongs to; externals are not workspaces and have their own tab. */
export function tabOf(status: ManagerStatus): Exclude<Tab, "external"> {
  return status === "archived" || status === "missing" ? "archived" : status;
}
