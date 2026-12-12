/**
 * `/workspace` manager entry point (PRD 4.6).
 *
 * The two-pane TUI is a separate task (T10). This module is the typed seam the command calls:
 * `createWorkspaceManager` decides how the manager opens, and `workspaceListLines` renders the
 * minimal registry list used until the TUI lands. The list never mutates state.
 */

import type { PiContext } from "./api.ts";
import type { RuntimeState } from "./runtime.ts";

export type WorkspaceManagerOutcome = { kind: "closed" } | { kind: "unavailable"; reason: string };

/** The manager contract the T10 TUI will implement. */
export interface WorkspaceManager {
  open(): Promise<WorkspaceManagerOutcome>;
}

export interface WorkspaceManagerContext {
  state: RuntimeState;
  ctx: PiContext;
}

export const MANAGER_UNWIRED_REASON =
  "the interactive /workspace manager is not wired in this build (tracked as T10); showing the registry list instead.";

/** Default manager: no TUI yet, so the command falls back to the plain list view. */
export function createWorkspaceManager(_context: WorkspaceManagerContext): WorkspaceManager {
  return {
    async open() {
      return { kind: "unavailable", reason: MANAGER_UNWIRED_REASON };
    },
  };
}

const FILTERS = [
  ["active", ["active"]],
  ["provisional", ["provisional"]],
  ["suspended", ["suspended"]],
  ["archived or missing", ["archived", "missing"]],
] as const;

/** Minimal list view: grouped by lifecycle, current workspace marked, no state changes. */
export function workspaceListLines(state: RuntimeState): string[] {
  const lines = ["pi-workspaces: managed workspaces"];
  const registry = state.registry;
  const repository = state.repository;
  if (registry === null || repository === null) {
    lines.push("- registry unavailable for this session");
    return lines;
  }

  const currentId = state.binding.kind === "managed" ? state.binding.workspace.id : null;
  const workspaces = registry.workspaces
    .list({ repositoryId: repository.id, kind: "root" })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  for (const [label, lifecycles] of FILTERS) {
    const matching = workspaces.filter((workspace) =>
      (lifecycles as readonly string[]).includes(workspace.lifecycle),
    );
    if (matching.length === 0) continue;
    lines.push(`${label}:`);
    for (const workspace of matching) {
      const marker = workspace.id === currentId ? " (current)" : "";
      const sessions = registry.associations.listForWorkspace(workspace.id).length;
      const branch = workspace.branch ?? "detached";
      lines.push(
        `  * ${workspace.displayName}${marker} [${workspace.lifecycle}] branch=${branch} sessions=${sessions} path=${workspace.path}`,
      );
    }
  }
  if (lines.length === 1) {
    lines.push("- none yet; create one with /workspace-new");
  }
  return lines;
}
