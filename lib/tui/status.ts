/**
 * Workspace status shown by the manager (PRD 4.6).
 *
 * Active means a managed work item that is not paused, including manually created workspaces and
 * the temporary children of a delegation. Suspended, archived and missing are the ones the panel
 * keeps out of the way until the user asks for them.
 */

import type { WorkspaceRecord } from "../types.ts";
import type { ManagerStatus } from "./types.ts";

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

/** A workspace the panel hides by default: paused, retired, or gone from disk. */
export function isInactive(status: ManagerStatus): boolean {
  return status !== "active";
}
