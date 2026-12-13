/**
 * Loads everything the manager renders, once per open and once after each mutation (PRD 4.6).
 *
 * The registry is read synchronously; ODD documents and Git state are read once here, never from
 * `render()`. Every unavailable fact becomes an explicit `null`/message so the view can say
 * "unknown" instead of inventing a value, and no load path throws into the TUI.
 */

import { existsSync } from "node:fs";
import { statusFacts } from "../git/status.ts";
import type { ExternalWorktree } from "../lifecycle/index.ts";
import type { Registry } from "../registry/index.ts";
import { getLease } from "../registry/index.ts";
import { sessionTitle } from "../session/title.ts";
import type { WorkspaceRecord } from "../types.ts";
import { errorMessage } from "./errors.ts";
import { loadOddRows, sessionOddView } from "./odd.ts";
import { workspaceStatus } from "./status.ts";
import type {
  ExternalRow,
  ManagerData,
  PendingIntegrationRow,
  SessionRow,
  WorkspaceRow,
} from "./types.ts";

export interface LoadManagerInput {
  registry: Registry | null;
  repositoryId: string | null;
  sessionId: string;
  currentWorkspaceId: string | null;
  now: () => number;
  /** Read Git dirty state for each workspace. Off in tests; on in a real session. */
  probeGit?: boolean;
  /** Enumerate unmanaged external worktrees. Omitted when the host cannot run Git. */
  externalWorktrees?: () => Promise<ExternalWorktree[]>;
}

function unavailable(reason: string, input: LoadManagerInput): ManagerData {
  return {
    repositoryId: input.repositoryId,
    currentWorkspaceId: input.currentWorkspaceId,
    sessionId: input.sessionId,
    loadedAt: input.now(),
    workspaces: [],
    externals: [],
    integrations: [],
    externalStatus: null,
    unavailable: reason,
  };
}

export async function loadManagerData(input: LoadManagerInput): Promise<ManagerData> {
  const { registry, repositoryId } = input;
  if (registry === null) {
    return unavailable("the workspace registry is unavailable for this session", input);
  }
  if (repositoryId === null) {
    return unavailable(
      "the repository could not be resolved for this session, so no managed workspaces are shown",
      input,
    );
  }

  const roots = registry.workspaces
    .list({ repositoryId, kind: "root" })
    .filter((workspace) => workspace.creationState === "created")
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  const workspaces: WorkspaceRow[] = [];
  for (const workspace of roots) {
    workspaces.push(await loadWorkspace(input, registry, workspace));
  }

  const { externals, externalStatus } = await loadExternals(input);

  return {
    repositoryId,
    currentWorkspaceId: input.currentWorkspaceId,
    sessionId: input.sessionId,
    loadedAt: input.now(),
    workspaces,
    externals,
    integrations: loadIntegrations(registry, repositoryId),
    externalStatus,
    unavailable: null,
  };
}

/**
 * Retained results waiting for this session's decision. Read straight from the registry so the
 * panel never guesses: a worker's change is only listed while its integration is undecided.
 */
function loadIntegrations(registry: Registry, repositoryId: string): PendingIntegrationRow[] {
  const rows: PendingIntegrationRow[] = [];
  for (const integration of registry.integrations.listUndecided(repositoryId)) {
    const child = registry.workspaces.get(integration.workspaceId);
    const delegation =
      integration.delegationId === null ? null : registry.delegations.get(integration.delegationId);
    const parent =
      delegation === null ? null : registry.workspaces.get(delegation.parentWorkspaceId);
    rows.push({
      id: integration.id,
      status: integration.status,
      role: delegation?.role ?? "worker",
      workspaceName: parent?.displayName ?? "unknown workspace",
      childPath: child?.path ?? null,
    });
  }
  return rows;
}

async function loadWorkspace(
  input: LoadManagerInput,
  registry: Registry,
  workspace: WorkspaceRecord,
): Promise<WorkspaceRow> {
  const status = workspaceStatus(workspace);
  const isCurrent = workspace.id === input.currentWorkspaceId;
  const odds = await loadOddRows(workspace);
  const sessions = loadSessions(input, registry, workspace, isCurrent, odds);
  const dirty = await readDirty(input, workspace);
  const lease = readLease(registry, workspace);

  return {
    id: workspace.id,
    displayName: workspace.displayName,
    status,
    provenance: workspace.provenance,
    branch: workspace.branch,
    path: workspace.path,
    directoryExists: existsSync(workspace.path),
    dirty,
    lease,
    lastActivityAt: workspace.lastActivityAt,
    sessionCount: sessions.length,
    pendingMove: workspace.pendingMove?.toPath ?? null,
    odds,
    sessions,
    isCurrent,
  };
}

function loadSessions(
  input: LoadManagerInput,
  registry: Registry,
  workspace: WorkspaceRecord,
  isCurrent: boolean,
  odds: WorkspaceRow["odds"],
): SessionRow[] {
  const seen = new Set<string>();
  const rows: SessionRow[] = [];
  for (const association of registry.associations.listForWorkspace(workspace.id)) {
    // Association history is append-only; the last entry per session is the current one.
    seen.add(association.sessionId);
  }
  for (const sessionId of seen) {
    const session = registry.sessions.get(sessionId);
    if (session === null) continue;
    rows.push({
      id: session.id,
      name: session.name ?? sessionTitle(session.file) ?? "(unnamed conversation)",
      lastActivityAt: session.lastActivityAt,
      odd: sessionOddView({
        sessionId: session.id,
        currentSessionId: input.sessionId,
        isBoundWorkspace: isCurrent,
        activeOdd: workspace.activeOdd,
        odds,
      }),
      isCurrent: session.id === input.sessionId,
    });
  }
  return rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

async function readDirty(
  input: LoadManagerInput,
  workspace: WorkspaceRecord,
): Promise<boolean | null> {
  if (input.probeGit === false) return null;
  if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") return null;
  try {
    const facts = await statusFacts(workspace.path);
    return facts.dirty || facts.untracked || facts.conflicted;
  } catch {
    return null;
  }
}

function readLease(registry: Registry, workspace: WorkspaceRecord): string | null {
  try {
    const lease = getLease(workspace.id, { dbPath: registry.dbPath });
    return lease === null ? null : `held by ${lease.ownerSessionId}`;
  } catch {
    return null;
  }
}

async function loadExternals(
  input: LoadManagerInput,
): Promise<{ externals: ExternalRow[]; externalStatus: string | null }> {
  if (input.externalWorktrees === undefined) {
    return { externals: [], externalStatus: null };
  }
  try {
    const worktrees = await input.externalWorktrees();
    return {
      externals: worktrees.map((worktree) => ({
        path: worktree.path,
        branch: worktree.branch,
        detached: worktree.detached,
      })),
      externalStatus: null,
    };
  } catch (error) {
    return {
      externals: [],
      externalStatus: `external worktrees are unavailable: ${errorMessage(error)}`,
    };
  }
}
