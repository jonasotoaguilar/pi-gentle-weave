/**
 * Session grouping contract for the workspace panel (S5/S9/S13).
 *
 * Sessions associated with an ODD workspace stay under that workspace, whether it is active,
 * finished or closed; removal never moves them to the primary checkout. Only sessions with no
 * association at all remain under the project's primary checkout, so no conversation is lost.
 */

import type { Registry } from "../registry/index.ts";
import type { RepositoryId, SessionRecord, WorkspaceId } from "../types.ts";

export interface RepositorySessionGroups {
  /** Sessions listed under each workspace id (unique per workspace). */
  byWorkspace: Map<WorkspaceId, SessionRecord[]>;
  /** Sessions with no association at all: the ones shown under the primary checkout. */
  unassociated: SessionRecord[];
}

export function groupRepositorySessions(
  registry: Registry,
  repositoryId: RepositoryId,
): RepositorySessionGroups {
  const byWorkspace = new Map<WorkspaceId, SessionRecord[]>();
  for (const workspace of registry.workspaces.list({ repositoryId, kind: "root" })) {
    const sessions: SessionRecord[] = [];
    const seen = new Set<string>();
    for (const association of registry.associations.listForWorkspace(workspace.id)) {
      if (seen.has(association.sessionId)) continue;
      seen.add(association.sessionId);
      const session = registry.sessions.get(association.sessionId);
      if (session !== null) sessions.push(session);
    }
    if (sessions.length > 0) byWorkspace.set(workspace.id, sessions);
  }

  const unassociated: SessionRecord[] = [];
  for (const session of registry.sessions.list({ repositoryId })) {
    if (registry.associations.currentWorkspaceForSession(session.id) !== null) continue;
    unassociated.push(session);
  }
  return { byWorkspace, unassociated };
}
