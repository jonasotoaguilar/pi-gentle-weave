/**
 * Loads everything the manager renders, once per open and once after each mutation (PRD 4.6).
 *
 * The registry is read synchronously; ODD documents and Git state are read once here, never from
 * `render()`. Every unavailable fact becomes an explicit `null`/message so the view can say
 * "unknown" instead of inventing a value, and no load path throws into the TUI.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { type AgentStatusEntry, readAgentStatus } from "../agent-status.ts";
import { statusFacts } from "../git/status.ts";
import type { ExternalWorktree } from "../lifecycle/index.ts";
import { parseOddTaskFile } from "../odd/index.ts";
import type { Registry } from "../registry/index.ts";
import { getLease } from "../registry/index.ts";
import { sessionTitle } from "../session/title.ts";
import type { WorkspaceRecord } from "../types.ts";
import { errorMessage } from "./errors.ts";
import { loadOddRows, sessionOddView, workspaceOddPaths } from "./odd.ts";
import { workspaceStatus } from "./status.ts";
import type {
  ExternalRow,
  ManagerData,
  PendingIntegrationRow,
  ProjectRow,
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
  /**
   * Gentle Shell agent-status entries keyed by cwd realpath. Injected by tests; otherwise read
   * from the resolved config home at load time.
   */
  agentStatus?: ReadonlyMap<string, AgentStatusEntry>;
  /** Config home of the agent-status files; defaults to the environment precedence. */
  configHome?: string;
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

  // The panel is grouped by project (S11): every repository in the registry contributes its
  // root workspaces, the current project first. Delegated sub-workspaces are not rows; the
  // loader counts them under their parent instead (S6).
  const statuses =
    input.agentStatus ?? readAgentStatus({ configHome: input.configHome, now: input.now() });
  const repositories = registry.repositories.list();
  const ordered = [
    ...repositories.filter((repository) => repository.id === repositoryId),
    ...repositories.filter((repository) => repository.id !== repositoryId),
  ];
  const workspaces: WorkspaceRow[] = [];
  const projects: ProjectRow[] = [];
  for (const repository of ordered) {
    const roots = registry.workspaces
      .list({ repositoryId: repository.id, kind: "root" })
      .filter((workspace) => workspace.creationState === "created")
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const rows: WorkspaceRow[] = [];
    for (const workspace of roots) {
      rows.push(await loadWorkspace(input, registry, workspace, repository.id, statuses));
    }
    projects.push({
      id: repository.id,
      name: projectName(repository.primaryPath),
      isCurrent: repository.id === repositoryId,
      workspaceCount: rows.length,
    });
    // Inside a project, ODD rows come first; the rest keep activity order.
    const oddRows = rows.filter((row) => (row.oddTitle ?? null) !== null);
    const plainRows = rows.filter((row) => (row.oddTitle ?? null) === null);
    workspaces.push(...oddRows, ...plainRows);
  }

  const { externals, externalStatus } = await loadExternals(input);

  return {
    repositoryId,
    currentWorkspaceId: input.currentWorkspaceId,
    sessionId: input.sessionId,
    loadedAt: input.now(),
    projects,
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
  repositoryId: string,
  statuses: ReadonlyMap<string, AgentStatusEntry>,
): Promise<WorkspaceRow> {
  const status = workspaceStatus(workspace);
  const isCurrent = workspace.id === input.currentWorkspaceId;
  const odds = await loadOddRows(workspace);
  const sessions = loadSessions(input, registry, workspace, isCurrent, odds);
  const dirty = await readDirty(input, workspace);
  const lease = readLeaseRecord(registry, workspace);
  const agentState = statuses.get(realpathOrSelf(workspace.path))?.state ?? "idle";

  return {
    id: workspace.id,
    displayName: workspace.displayName,
    repositoryId,
    oddTitle: oddTitle(workspace),
    delegationCount: delegationCount(registry, workspace),
    agentState,
    leaseOwnerSessionId: lease?.ownerSessionId ?? null,
    takeoverIdle:
      lease !== null && lease.ownerSessionId !== input.sessionId && agentState === "idle",
    status,
    provenance: workspace.provenance,
    branch: workspace.branch,
    path: workspace.path,
    directoryExists: existsSync(workspace.path),
    dirty,
    lease: lease === null ? null : `held by ${lease.ownerSessionId}`,
    lastActivityAt: workspace.lastActivityAt,
    sessionCount: sessions.length,
    pendingMove: workspace.pendingMove?.toPath ?? null,
    odds,
    sessions,
    isCurrent,
  };
}

function projectName(primaryPath: string): string {
  const name = basename(primaryPath);
  return name === "" ? primaryPath : name;
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Delegated children (`--<role>` sub-workspaces) summarised under the parent row, never rows. */
function delegationCount(registry: Registry, workspace: WorkspaceRecord): number {
  return registry.workspaces
    .list({ repositoryId: workspace.repositoryId, parentWorkspaceId: workspace.id })
    .filter(
      (child) =>
        child.creationState === "created" &&
        (child.provenance === "delegated" ||
          child.kind !== "root" ||
          child.displayName.includes("--")),
    ).length;
}

/**
 * The ODD title the row is labelled with: the first `# Title` of the primary ODD document,
 * falling back to the ODD path's file stem when the document cannot be read or has no title.
 * Workspaces without an ODD keep today's label (null here).
 */
function oddTitle(workspace: WorkspaceRecord): string | null {
  const [oddPath] = workspaceOddPaths(workspace);
  if (oddPath === undefined) return null;
  try {
    const parsed = parseOddTaskFile(readFileSync(join(workspace.path, oddPath), "utf8"), oddPath);
    if (parsed.title !== "") return parsed.title;
  } catch {
    // Fall through to the stem.
  }
  const stem = basename(oddPath).replace(/\.md$/i, "");
  return stem === "" ? null : stem;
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

function readLeaseRecord(registry: Registry, workspace: WorkspaceRecord) {
  try {
    return getLease(workspace.id, { dbPath: registry.dbPath });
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
