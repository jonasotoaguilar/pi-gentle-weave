/**
 * Discoverability of archived conversations (PRD 4.5.1).
 *
 * Archived workspaces keep their registry record and every conversation association, so a resume
 * can go through the existing missing-workspace recovery flow instead of opening the primary
 * checkout or the latest base. This is a view over the registry, not a second recovery system.
 */

import type { Registry } from "../registry/index.ts";
import type {
  Lifecycle,
  RepositoryRecord,
  SessionId,
  SessionIdentityOutcome,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import { canonicalPath } from "./env.ts";

export interface ArchivedSessionInfo {
  sessionId: SessionId;
  name: string | null;
  identity: SessionIdentityOutcome;
  meaningful: boolean;
  /** Workspace identity the conversation belonged to. */
  workspaceId: WorkspaceId;
  workspaceName: string;
  lifecycle: Lifecycle;
  path: string;
  previousPaths: string[];
  branch: string | null;
  recoveryRevision: string | null;
  /** Historical cwds the conversation was recorded under. */
  cwdAliases: string[];
}

/** Archived conversations of the repository at `repoPath`, ordered by workspace and session. */
export async function archivedSessions(
  repoPath: string,
  registry: Registry,
): Promise<ArchivedSessionInfo[]> {
  const repository = await repositoryAt(repoPath, registry);
  if (repository === null) return [];

  const result: ArchivedSessionInfo[] = [];
  const workspaces = registry.workspaces
    .list({ repositoryId: repository.id, lifecycle: "archived" })
    .filter((workspace) => workspace.kind === "root");
  for (const workspace of workspaces) {
    const associations = registry.associations.listForWorkspace(workspace.id);
    for (const sessionId of new Set(associations.map((association) => association.sessionId))) {
      const session = registry.sessions.get(sessionId);
      if (session === null) continue;
      result.push({
        sessionId,
        name: session.name,
        identity: session.identity,
        meaningful: session.meaningful,
        workspaceId: workspace.id,
        workspaceName: workspace.displayName,
        lifecycle: workspace.lifecycle,
        path: workspace.path,
        previousPaths: workspace.previousPaths,
        branch: workspace.branch,
        recoveryRevision: workspace.recoveryRevision,
        cwdAliases: [
          ...new Set(
            associations
              .filter((association) => association.sessionId === sessionId)
              .map((association) => association.cwd),
          ),
        ],
      });
    }
  }
  return result;
}

async function repositoryAt(
  repoPath: string,
  registry: Registry,
): Promise<RepositoryRecord | null> {
  const target = await canonicalPath(repoPath);
  for (const record of registry.repositories.list()) {
    if ((await canonicalPath(record.primaryPath)) === target) return record;
  }
  const workspace = await workspaceAt(target, registry);
  return workspace === null ? null : registry.repositories.get(workspace.repositoryId);
}

async function workspaceAt(target: string, registry: Registry): Promise<WorkspaceRecord | null> {
  for (const workspace of registry.workspaces.list()) {
    if ((await canonicalPath(workspace.path)) === target) return workspace;
  }
  return null;
}
