/**
 * Loads everything the manager renders, once per open and once after each mutation (PRD 4.6).
 *
 * The registry is read synchronously; ODD documents and Git state are read once here, never from
 * `render()`. Every unavailable fact becomes an explicit `null`/message so the view can say
 * "unknown" instead of inventing a value, and no load path throws into the TUI.
 */

import { existsSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { type AgentStatusEntry, listAgentStatusEntries, readAgentStatus } from "../agent-status.ts";
import { readHeadBranch } from "../git/branch-state.ts";
import { defaultBranchRef } from "../git/default-branch.ts";
import { runGit } from "../git/runner.ts";
import { statusFacts } from "../git/status.ts";
import { primaryTagState, tagState, workspaceTags } from "../odd/index.ts";
import { associatedFromHistory } from "../odd-panel/odd-session.ts";
import type { Registry } from "../registry/index.ts";
import { getLease, getPrimaryClaim, isProcessAlive } from "../registry/index.ts";
import { readSessionFacts, type SessionFileFacts } from "../session/title.ts";
import type { SessionRecord, WorkspaceRecord } from "../types.ts";
import {
  loadOddDocInfo,
  sessionOddView,
  workspaceOddDocumentPaths,
  workspaceOddPaths,
} from "./odd.ts";
import { workspaceStatus } from "./status.ts";
import type {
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
  /** Load every registered project. Off by default: opening the panel reads only this project. */
  allProjects?: boolean;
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
    integrations: [],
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
  // Sessions live in their own files: keying by cwd would drop a second session on the same cwd.
  const liveEntries =
    input.agentStatus === undefined
      ? listAgentStatusEntries({ configHome: input.configHome, now: input.now() })
      : [...input.agentStatus.values()];
  const live = liveSessionsIndex(liveEntries, input.sessionId);
  const repositories = registry.repositories.list();
  const currentProject = repositories.filter((repository) => repository.id === repositoryId);
  // Opening the panel costs one project, not every project the registry has ever seen: the rest
  // are read when the all-projects view asks for them.
  const ordered =
    input.allProjects === true
      ? [...currentProject, ...repositories.filter((repository) => repository.id !== repositoryId)]
      : currentProject;
  const workspaces: WorkspaceRow[] = [];
  const projects: ProjectRow[] = [];
  // Session-history ODD attribution, read at most once per session per load.
  const historyCache = new Map<string, Promise<ReadonlySet<string>>>();
  for (const repository of ordered) {
    const baseRef = await defaultBranchRef(repository.primaryPath).catch(() => null);
    const roots = registry.workspaces
      .list({ repositoryId: repository.id, kind: "root" })
      // Archived and missing records are tombstones of worktrees that left the panel; only the
      // ones that exist stay rows.
      .filter(
        (workspace) =>
          workspace.creationState === "created" &&
          (workspace.lifecycle === "active" ||
            (workspace.lifecycle === "archived" && workspace.closed === true)),
      )
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    const rows: WorkspaceRow[] = [];
    for (const workspace of roots) {
      rows.push(
        ...(await loadWorkspaceRows(
          input,
          registry,
          workspace,
          repository,
          statuses,
          live,
          liveEntries,
          baseRef,
          historyCache,
        )),
      );
    }
    rows.push(await loadPrimaryCheckout(input, registry, repository, statuses, live, liveEntries));
    rows.push(
      ...(await loadUnmanagedWorktrees(
        input,
        repository,
        registry.workspaces.list({ repositoryId: repository.id }),
        statuses,
        liveEntries,
        baseRef,
      )),
    );
    // S4: only the primary checkout may be empty (zero sessions) and still listed.
    // Every non-primary zero-session row — unmanaged worktrees included — is omitted
    // here, so it also drops out of the project's workspaceCount. Registry records
    // and cleanup/removal logic are untouched; this only narrows the loader's rows.
    const visibleRows = rows.filter(
      (row) => row.isPrimaryCheckout === true || row.sessionCount > 0,
    );
    projects.push({
      id: repository.id,
      name: projectName(repository.primaryPath),
      isCurrent: repository.id === repositoryId,
      workspaceCount: visibleRows.length,
    });
    // Inside a project, ODD rows come first; the rest keep activity order.
    const oddRows = visibleRows.filter((row) => (row.oddTitle ?? null) !== null);
    const plainRows = visibleRows.filter((row) => (row.oddTitle ?? null) === null);
    workspaces.push(...oddRows, ...plainRows);
  }

  return {
    repositoryId,
    currentWorkspaceId: input.currentWorkspaceId,
    sessionId: input.sessionId,
    loadedAt: input.now(),
    projects,
    workspaces,
    integrations: loadIntegrations(registry, repositoryId),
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
      taskLabel: delegation?.taskLabel ?? null,
      parentWorkspaceId: parent?.id ?? null,
      workspaceName: parent?.displayName ?? "unknown workspace",
      childPath: child?.path ?? null,
    });
  }
  return rows;
}

/**
 * The project's primary checkout as a row: the conversations recorded there that belong to no
 * managed workspace, which is where every session from before this extension existed lives. Its
 * directory is the checkout itself, so it never carries a lease, a lifecycle or an ODD of its own.
 */
async function loadPrimaryCheckout(
  input: LoadManagerInput,
  registry: Registry,
  repository: { id: string; primaryPath: string; createdAt: number },
  statuses: ReadonlyMap<string, AgentStatusEntry>,
  live: ReadonlyMap<string, AgentStatusEntry>,
  liveEntries: readonly AgentStatusEntry[],
): Promise<WorkspaceRow> {
  const sessions: SessionRow[] = [];
  const current = input.currentWorkspaceId === null && repository.id === input.repositoryId;
  const candidates = registry.sessions
    .list({ repositoryId: repository.id })
    // Sessions with no workspace/ODD association belong to the primary checkout (S13).
    .filter((session) => registry.associations.currentWorkspaceForSession(session.id) === null);
  for (const { session, facts } of await sessionFactsFor(candidates)) {
    // The live session this panel runs in is listed immediately even before its transcript has a
    // user turn, is renamed or the file can be read; other rows still need a started session.
    const isCurrentSession = current && session.id === input.sessionId;
    if (!isCurrentSession && !isStartedSession(session, facts)) continue;
    sessions.push({
      id: session.id,
      name: session.name ?? facts?.title ?? "(unnamed conversation)",
      ...liveFacts(live, session.id),
      lastActivityAt: facts?.lastActivityAt ?? session.lastActivityAt,
      odd: sessionOddView({
        sessionId: session.id,
        currentSessionId: input.sessionId,
        isBoundWorkspace: false,
        activeOdd: null,
        odds: [],
      }),
      isCurrent: isCurrentSession,
    });
  }
  sortSessions(sessions);
  // The primary-checkout write claim (S5): which session claimed this checkout for writing, if
  // any. Read fail-open like every other load fact, so a missing claim never breaks the panel.
  let primaryClaim: WorkspaceRow["primaryClaim"] = null;
  try {
    const claim = getPrimaryClaim(repository.id, { dbPath: registry.dbPath });
    if (claim !== null) primaryClaim = { sessionId: claim.sessionId, branch: claim.branch };
  } catch {
    primaryClaim = null;
  }
  const lastActivityAt = sessions[0]?.lastActivityAt ?? 0;
  const open =
    aliveEntriesAt(liveEntries, repository.primaryPath, input.sessionId).length > 0 ||
    sessions.some(
      (session) => session.open === true && !session.isCurrent && session.id !== input.sessionId,
    );
  return {
    id: `primary:${repository.id}`,
    oddPath: null,
    displayName: "primary checkout",
    isPrimaryCheckout: true,
    primaryClaim,
    repositoryId: repository.id,
    oddTitle: null,
    delegationCount: 0,
    closed: false,
    tags: primaryTagState(),
    agentState: statuses.get(realpathOrSelf(repository.primaryPath))?.state ?? "idle",
    open,
    leaseOwnerSessionId: null,
    takeoverIdle: false,
    status: "active",
    provenance: "primary",
    branch: readHeadBranch(repository.primaryPath),
    path: repository.primaryPath,
    directoryExists: true,
    dirty: null,
    lease: null,
    lastActivityAt,
    sessionCount: sessions.length,
    pendingMove: null,
    odds: [],
    sessions,
    // Current only when the session sits in the primary checkout of *this* project.
    isCurrent: current,
  };
}

/**
 * Every live Gentle Shell status entry currently at a directory. The current session's own
 * heartbeat is never an entry from another Pi: it is skipped both by session id and by process,
 * because after `/new` the publisher can still carry the previous session id while the same
 * process keeps working in the new one. An entry from another process with a null sessionId is
 * not the current session and still counts. The current session's live state still shows on its
 * session row via `liveFacts`, which this does not touch.
 */
function aliveEntriesAt(
  entries: readonly AgentStatusEntry[],
  directory: string,
  excludeSessionId?: string,
): AgentStatusEntry[] {
  const target = realpathOrSelf(directory);
  return entries.filter(
    (entry) =>
      entry.pid !== process.pid &&
      (excludeSessionId === undefined || entry.sessionId !== excludeSessionId) &&
      realpathOrSelf(entry.cwd) === target &&
      (entry.pid === null || isProcessAlive(entry.pid)),
  );
}

/**
 * Worktrees Git knows that the registry has no record of: created outside this extension, by the
 * agent through bash or by hand. They carry zero sessions, so the S4 filter in
 * `loadManagerData` omits them from the panel list (only the primary checkout may be empty and
 * listed); their ODD is still read from their own changes for the row built here, because that
 * is the only place it exists for them.
 */
async function loadUnmanagedWorktrees(
  input: LoadManagerInput,
  repository: { id: string; primaryPath: string },
  registered: readonly WorkspaceRecord[],
  statuses: ReadonlyMap<string, AgentStatusEntry>,
  liveEntries: readonly AgentStatusEntry[],
  baseRef: string | null,
): Promise<WorkspaceRow[]> {
  if (input.probeGit === false) return [];
  const known = new Set<string>();
  for (const workspace of registered) {
    known.add(workspace.path);
    known.add(realpathOrSelf(workspace.path));
  }
  known.add(repository.primaryPath);
  known.add(realpathOrSelf(repository.primaryPath));
  const out = await runGit(repository.primaryPath, ["worktree", "list", "--porcelain"], {
    allowFailure: true,
  });
  if (out.code !== 0) return [];
  const rows: WorkspaceRow[] = [];
  let path: string | null = null;
  let branch: string | null = null;
  const flush = async (exists = true): Promise<void> => {
    if (!exists || path === null || known.has(path) || known.has(realpathOrSelf(path))) return;
    if (!existsSync(path)) return;
    const odd = await detectOddInWorktree(path, baseRef);
    const entry = statuses.get(realpathOrSelf(path));
    rows.push({
      id: `unmanaged:${path}`,
      oddPath: odd?.path ?? null,
      displayName: branch ?? basename(path),
      unmanaged: true,
      repositoryId: repository.id,
      oddTitle: odd?.title ?? null,
      delegationCount: 0,
      closed: false,
      tags: tagState(false, false),
      agentState: entry?.state ?? "idle",
      open: aliveEntriesAt(liveEntries, path, input.sessionId).length > 0,
      leaseOwnerSessionId: null,
      takeoverIdle: false,
      status: "active",
      provenance: "external",
      branch,
      path,
      directoryExists: true,
      dirty: null,
      lease: null,
      lastActivityAt: await lastActivityOf(path),
      sessionCount: 0,
      pendingMove: null,
      // Only the path is known about a foreign worktree's ODD: no source to name, no progress to show.
      odds: odd === null ? [] : [{ path: odd.path, progress: "", source: "unknown" }],
      sessions: [],
      isCurrent: false,
    });
  };
  let prunable = false;
  for (const line of out.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      await flush();
      path = line.slice("worktree ".length).trim();
      branch = null;
      prunable = false;
    } else if (line.startsWith("branch refs/heads/")) {
      branch = line.slice("branch refs/heads/".length).trim();
    } else if (line.startsWith("prunable")) {
      // Git still remembers a worktree whose directory is gone; it is not a row.
      prunable = true;
    } else if (line.trim() === "") {
      await flush(!prunable);
      path = null;
      branch = null;
      prunable = false;
    }
  }
  await flush();
  return rows;
}

/**
 * When a foreign worktree was last touched: its newest commit, or the directory's own modification
 * time when it has none. A row never shows "never": every worktree has a directory with a time.
 */
async function lastActivityOf(path: string): Promise<number> {
  const log = await runGit(path, ["log", "-1", "--format=%ct"], { allowFailure: true });
  if (log.code === 0) {
    const seconds = Number(log.stdout.trim());
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  }
  try {
    return Math.round((await stat(path)).mtimeMs);
  } catch {
    return Date.now();
  }
}

/** The ODD a foreign worktree is working on, read from the files it changed against the base. */
async function detectOddInWorktree(
  worktreePath: string,
  base: string | null,
): Promise<{ path: string; title: string } | null> {
  if (base === null) return null;
  const names = new Set<string>();
  const diff = await runGit(worktreePath, ["diff", "--name-only", `${base}...HEAD`], {
    allowFailure: true,
  });
  if (diff.code === 0)
    for (const line of diff.stdout.split("\n")) if (line.trim() !== "") names.add(line.trim());
  const status = await runGit(worktreePath, ["status", "--porcelain"], { allowFailure: true });
  if (status.code === 0) {
    for (const line of status.stdout.split("\n")) {
      const file = line.slice(3).trim();
      if (file !== "") names.add(file);
    }
  }
  for (const name of names) {
    if (!/^odd\/tasks\/[^/]+\.md$/.test(name)) continue;
    const stem = name.slice("odd/tasks/".length, -".md".length);
    return { path: name, title: stem };
  }
  return null;
}

/**
 * Sessions another live Pi has open, keyed by session id, from Gentle Shell agent-status. The
 * heartbeat written by this same process is the session running here: after `/new` its publisher
 * can still name the previous session, so it is indexed under the running session id and never
 * under another row's id.
 */
function liveSessionsIndex(
  entries: readonly AgentStatusEntry[],
  currentSessionId: string,
): Map<string, AgentStatusEntry> {
  const live = new Map<string, AgentStatusEntry>();
  for (const entry of entries) {
    if (entry.pid !== null && !isProcessAlive(entry.pid)) continue;
    if (entry.pid === process.pid) {
      live.set(currentSessionId, entry);
      continue;
    }
    if (entry.sessionId === null) continue;
    live.set(entry.sessionId, entry);
  }
  return live;
}

type StartedSession = { session: SessionRecord; facts: SessionFileFacts | null };

function buildSessionRow(
  input: LoadManagerInput,
  started: StartedSession,
  odds: WorkspaceRow["odds"],
  activeOdd: string | null,
  isBoundWorkspace: boolean,
  rowIsCurrent: boolean,
  live: ReadonlyMap<string, AgentStatusEntry>,
): SessionRow {
  const { session, facts } = started;
  return {
    id: session.id,
    name: session.name ?? facts?.title ?? "(unnamed conversation)",
    ...liveFacts(live, session.id),
    lastActivityAt: facts?.lastActivityAt ?? session.lastActivityAt,
    odd: sessionOddView({
      sessionId: session.id,
      currentSessionId: input.sessionId,
      isBoundWorkspace,
      activeOdd,
      odds,
    }),
    isCurrent: session.id === input.sessionId && rowIsCurrent,
  };
}

/**
 * The ODD names a session's own transcript attributes it to (successful write/edit touches,
 * persisted odd-touch entries, subagent Spec/files_changed lines), read fail-open: an
 * unreadable or malformed session file attributes nothing. Cached per load.
 */
function historyOddNames(
  session: SessionRecord,
  cache: Map<string, Promise<ReadonlySet<string>>>,
): Promise<ReadonlySet<string>> {
  let pending = cache.get(session.id);
  if (pending === undefined) {
    pending = (async (): Promise<ReadonlySet<string>> => {
      if (session.file === null) return new Set();
      try {
        const text = await readFile(session.file, "utf8");
        const entries: unknown[] = [];
        for (const line of text.split("\n")) {
          if (line.trim() === "") continue;
          try {
            entries.push(JSON.parse(line));
          } catch {
            // One malformed line costs only itself.
          }
        }
        return associatedFromHistory(entries) as ReadonlySet<string>;
      } catch {
        return new Set();
      }
    })();
    cache.set(session.id, pending);
  }
  return pending;
}

/**
 * One managed root worktree expands into one row PER ODD document (S2): the union of its
 * registered ODD paths and the documents scanned on disk. A worktree with no ODD document
 * keeps a single row with `oddPath: null`. Rows are derived from ODD documents, never from
 * sessions (S5 inverted): a row with zero attributed sessions is NOT listed at all, so
 * deleting a worktree/ODD's last session removes its row (the registry record stays).
 * The primary checkout is not a managed row and is always listed, even empty; unmanaged
 * worktrees carry zero sessions, so the S4 filter in `loadManagerData` omits them.
 */
async function loadWorkspaceRows(
  input: LoadManagerInput,
  registry: Registry,
  workspace: WorkspaceRecord,
  repository: { id: string; primaryPath: string },
  statuses: ReadonlyMap<string, AgentStatusEntry>,
  live: ReadonlyMap<string, AgentStatusEntry>,
  liveEntries: readonly AgentStatusEntry[],
  baseRef: string | null,
  historyCache: Map<string, Promise<ReadonlySet<string>>>,
): Promise<WorkspaceRow[]> {
  const closed = workspace.closed === true;
  const status = closed ? "active" : workspaceStatus(workspace);
  const workspaceCurrent = workspace.id === input.currentWorkspaceId;
  const oddPaths = workspaceOddDocumentPaths(workspace);

  // Started candidate sessions of the workspace, read once for every row it expands into.
  const seen = new Set<string>();
  for (const association of registry.associations.listForWorkspace(workspace.id)) {
    seen.add(association.sessionId);
  }
  const candidates: SessionRecord[] = [];
  for (const sessionId of seen) {
    const session = registry.sessions.get(sessionId);
    if (session !== null) candidates.push(session);
  }
  // The session this panel runs in is physically in the current workspace even before an
  // association row lands for it (the binding fallback), so it counts as a candidate there.
  if (workspaceCurrent && !seen.has(input.sessionId)) {
    const current = registry.sessions.get(input.sessionId);
    if (current !== null) candidates.push(current);
  }
  const startedSessions: StartedSession[] = [];
  for (const entry of await sessionFactsFor(candidates)) {
    // The live session bound to this workspace is listed immediately even before it is started.
    const isCurrentBound = workspaceCurrent && entry.session.id === input.sessionId;
    if (isCurrentBound || isStartedSession(entry.session, entry.facts)) startedSessions.push(entry);
  }

  // Recorded session<->ODD touches for this workspace, keyed by session.
  const recordedBySession = new Map<string, Set<string>>();
  for (const touch of registry.sessionOdds.listForWorkspace(workspace.id)) {
    const paths = recordedBySession.get(touch.sessionId) ?? new Set<string>();
    paths.add(touch.oddPath);
    recordedBySession.set(touch.sessionId, paths);
  }
  const oddPathSet = new Set(oddPaths);
  const stemOf = (path: string): string => basename(path).replace(/\.md$/i, "");
  const pathByStem = new Map(oddPaths.map((path) => [stemOf(path), path]));

  // Attribute each started session to the ODD document(s) it worked on: recorded touches
  // first, then the transcript history backfill for pre-existing sessions with no touches
  // yet, then the sole-ODD/current fallbacks so a single-document worktree (and the live
  // current session on its active ODD) keeps its sessions listed.
  const attribution = new Map<string, ReadonlySet<string>>();
  for (const { session } of startedSessions) {
    let attributed: ReadonlySet<string> | null = null;
    const recorded = recordedBySession.get(session.id);
    if (recorded !== undefined && recorded.size > 0) {
      const known = new Set([...recorded].filter((path) => oddPathSet.has(path)));
      if (known.size > 0) attributed = known;
    }
    if (attributed === null && oddPaths.length > 1) {
      const names = await historyOddNames(session, historyCache);
      const known = new Set<string>();
      for (const name of names) {
        const path = pathByStem.get(name);
        if (path !== undefined) known.add(path);
      }
      if (known.size > 0) attributed = known;
    }
    if (attributed === null && oddPaths.length === 1) attributed = new Set(oddPaths);
    if (
      attributed === null &&
      session.id === input.sessionId &&
      workspaceCurrent &&
      workspace.activeOdd !== null &&
      oddPathSet.has(workspace.activeOdd)
    ) {
      attributed = new Set([workspace.activeOdd]);
    }
    attribution.set(session.id, attributed ?? new Set());
  }

  const gitFacts = await readGitFacts(input, workspace, baseRef);
  const lease = readLeaseRecord(registry, workspace);
  const agentState = statuses.get(realpathOrSelf(workspace.path))?.state ?? "idle";
  const directoryExists = existsSync(workspace.path);
  const closeTag = closed || !directoryExists;
  const aliveHere = aliveEntriesAt(liveEntries, workspace.path, input.sessionId).length > 0;

  const baseRow = (sessions: SessionRow[], rowIsCurrent: boolean): WorkspaceRow => ({
    id: workspace.id,
    workspaceId: workspace.id,
    displayName: workspace.displayName,
    repositoryId: repository.id,
    delegationCount: delegationCount(registry, workspace),
    closed,
    agentState,
    open:
      aliveHere ||
      sessions.some(
        (session) => session.open === true && !session.isCurrent && session.id !== input.sessionId,
      ),
    leaseOwnerSessionId: lease?.ownerSessionId ?? null,
    takeoverIdle:
      lease !== null && lease.ownerSessionId !== input.sessionId && agentState === "idle",
    status,
    provenance: workspace.provenance,
    branch: workspace.branch,
    path: workspace.path,
    directoryExists,
    dirty: gitFacts.dirty,
    ...(gitFacts.changes === undefined ? {} : { changes: gitFacts.changes }),
    lease: lease !== null && lease.ownerSessionId !== input.sessionId ? "another session" : null,
    lastActivityAt: sessions[0]?.lastActivityAt ?? workspace.lastActivityAt,
    sessionCount: sessions.length,
    pendingMove: workspace.pendingMove?.toPath ?? null,
    odds: [],
    sessions,
    isCurrent: rowIsCurrent,
  });

  // No ODD document: today's single row, hidden while it has zero sessions (S5).
  if (oddPaths.length === 0) {
    const sessions = startedSessions
      .map((started) =>
        buildSessionRow(
          input,
          started,
          [],
          workspace.activeOdd,
          workspaceCurrent,
          workspaceCurrent,
          live,
        ),
      )
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    if (sessions.length === 0) return [];
    const tags = await workspaceTags(workspace, { repositoryPath: repository.primaryPath });
    return [
      { ...baseRow(sessions, workspaceCurrent), oddPath: null, oddTitle: null, odds: [], tags },
    ];
  }

  const infos = await Promise.all(
    oddPaths.map((path) =>
      loadOddDocInfo(workspace, path, { repositoryPath: repository.primaryPath }),
    ),
  );
  // Phantom ODDs (S2): a REGISTERED path with no readable document anywhere (worktree
  // file, kept-branch `git show`, or primary checkout) is dropped — never a standalone
  // `tasks unknown` row pointing at a nonexistent file. If the workspace had registered
  // paths and NONE resolve, it emits no rows at all (no fallback to the no-ODD row).
  // Scanned on-disk paths are unaffected; a readable zero-task doc is not a phantom.
  const registeredPaths = new Set(workspaceOddPaths(workspace));
  const isPhantom = (path: string, readable: boolean): boolean =>
    registeredPaths.has(path) && !readable;
  if (registeredPaths.size > 0 && infos.every((info) => !info.readable)) {
    return [];
  }
  const titleCounts = new Map<string, number>();
  for (const [index, info] of infos.entries()) {
    const oddPath = oddPaths[index];
    if (oddPath === undefined || isPhantom(oddPath, info.readable)) continue;
    if (info.title !== null) titleCounts.set(info.title, (titleCounts.get(info.title) ?? 0) + 1);
  }

  const expanded: Array<{ row: WorkspaceRow; rank: number }> = [];
  for (const [index, oddPath] of oddPaths.entries()) {
    const info = infos[index];
    if (info === undefined) continue;
    if (isPhantom(oddPath, info.readable)) continue;
    const rowSessions = startedSessions
      .filter((started) => attribution.get(started.session.id)?.has(oddPath) === true)
      .map((started) =>
        buildSessionRow(
          input,
          started,
          [info.row],
          oddPath,
          workspaceCurrent,
          // Row-level current is decided below; session current follows the row.
          false,
          live,
        ),
      )
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    // S5 (inverted): an ODD row with zero attributed sessions is not listed.
    if (rowSessions.length === 0) continue;
    const containsCurrent = rowSessions.some((session) => session.id === input.sessionId);
    const isCurrent = workspaceCurrent && (containsCurrent || oddPath === workspace.activeOdd);
    for (const session of rowSessions) {
      if (session.id === input.sessionId) session.isCurrent = isCurrent;
    }
    const label =
      info.title === null
        ? undefined
        : (titleCounts.get(info.title) ?? 0) > 1
          ? `${info.title} (${stemOf(oddPath)})`
          : info.title;
    expanded.push({
      rank: containsCurrent ? 0 : isCurrent ? 1 : 2,
      row: {
        ...baseRow(rowSessions, isCurrent),
        id: `${workspace.id}#${oddPath}`,
        oddPath,
        ...(label === undefined ? {} : { label }),
        oddTitle: info.title,
        odds: [info.row],
        tags: tagState(closeTag, info.finished),
      },
    });
  }
  // The current ODD row leads its workspace group; the rest keep discovery order.
  expanded.sort((a, b) => a.rank - b.rank);
  return expanded.map((entry) => entry.row);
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
/** Isolated worktrees currently generated under this workspace: live worker children only. */
function isolatedChildren(registry: Registry, workspace: WorkspaceRecord): WorkspaceRecord[] {
  return registry.workspaces
    .list({ repositoryId: workspace.repositoryId, parentWorkspaceId: workspace.id })
    .filter(
      (child) =>
        child.creationState === "created" &&
        child.kind === "worker" &&
        (child.lifecycle === "active" || child.lifecycle === "provisional"),
    );
}

/** Isolated worker worktree count shown on the parent row. */
function delegationCount(registry: Registry, workspace: WorkspaceRecord): number {
  return isolatedChildren(registry, workspace).length;
}

function liveFacts(
  live: ReadonlyMap<string, AgentStatusEntry>,
  sessionId: string,
): { open: boolean; live: "working" | "blocked" | null } {
  const entry = live.get(sessionId);
  if (entry === undefined) return { open: false, live: null };
  return {
    open: true,
    live: entry.state === "working" || entry.state === "blocked" ? entry.state : null,
  };
}

function sortSessions(sessions: SessionRow[]): void {
  const active = (row: SessionRow): number => (row.isCurrent || row.open === true ? 1 : 0);
  sessions.sort((a, b) => active(b) - active(a) || b.lastActivityAt - a.lastActivityAt);
}

async function sessionFactsFor(
  sessions: readonly SessionRecord[],
): Promise<Array<{ session: SessionRecord; facts: SessionFileFacts | null }>> {
  return Promise.all(
    sessions.map(async (session) => ({
      session,
      facts: await readSessionFacts(session.file),
    })),
  );
}

function isStartedSession(session: SessionRecord, facts: SessionFileFacts | null): boolean {
  return session.name !== null || session.meaningful === true || (facts?.started ?? false);
}

async function readGitFacts(
  input: LoadManagerInput,
  workspace: WorkspaceRecord,
  baseRef: string | null,
): Promise<{ dirty: boolean | null; changes: WorkspaceRow["changes"] }> {
  if (input.probeGit === false) return { dirty: null, changes: undefined };
  if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
    return { dirty: null, changes: undefined };
  }
  try {
    const facts = await statusFacts(workspace.path);
    const dirty = facts.dirty || facts.untracked || facts.conflicted;
    return { dirty, changes: await readChanges(workspace, baseRef) };
  } catch {
    return { dirty: null, changes: undefined };
  }
}

/**
 * Commits and changed lines the workspace branch carries over the current principal branch,
 * computed like `/files`: the branch's committed paths against the merge-base with main, then a
 * tree diff of HEAD vs the current main limited to those paths. After a merge — or a squash merge
 * — main holds the same content, so the line deltas and the ahead/behind counts drop to zero;
 * only work still missing from main shows as `↑ahead`/`↓behind` and `+added · -removed`.
 */
async function readChanges(
  workspace: WorkspaceRecord,
  baseRef: string | null,
): Promise<WorkspaceRow["changes"]> {
  let added = 0;
  let removed = 0;
  let ahead = 0;
  let behind = 0;
  const base = baseRef;
  if (base === null) return { added, removed, ahead, behind };
  const mergeBase = await runGit(workspace.path, ["merge-base", base, "HEAD"], {
    allowFailure: true,
  });
  const mergeRef = mergeBase.code === 0 ? mergeBase.stdout.trim() : "";
  if (mergeRef === "") return { added, removed, ahead, behind };
  const names = await runGit(workspace.path, ["diff", "--name-only", mergeRef, "HEAD"], {
    allowFailure: true,
  });
  const branchPaths =
    names.code === 0 ? names.stdout.split("\n").filter((line) => line.trim() !== "") : [];
  let contentMatchesMain = false;
  if (branchPaths.length > 0) {
    const numstat = await runGit(
      workspace.path,
      ["diff", "--numstat", base, "HEAD", "--", ...branchPaths],
      { allowFailure: true },
    );
    if (numstat.code === 0) {
      for (const line of numstat.stdout.split("\n")) {
        const [a, r] = line.split("\t");
        if (a === undefined || r === undefined) continue;
        const n = Number(a);
        const m = Number(r);
        if (Number.isFinite(n)) added += n;
        if (Number.isFinite(m)) removed += m;
      }
      contentMatchesMain = added === 0 && removed === 0;
    }
  }
  if (!contentMatchesMain) {
    const count = await runGit(
      workspace.path,
      ["rev-list", "--left-right", "--count", `${base}...HEAD`],
      { allowFailure: true },
    );
    if (count.code === 0) {
      const [left, right] = count.stdout.trim().split(/\s+/);
      behind = Number(left) || 0;
      ahead = Number(right) || 0;
    }
  }
  return { added, removed, ahead, behind };
}

function readLeaseRecord(registry: Registry, workspace: WorkspaceRecord) {
  try {
    return getLease(workspace.id, { dbPath: registry.dbPath });
  } catch {
    return null;
  }
}
