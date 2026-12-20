/**
 * Structural types for the `/workspace` manager TUI (PRD 4.6).
 *
 * These are the public Pi TUI contracts the manager uses: a component renders lines for a width,
 * receives terminal input and is told to invalidate cached output. Keeping them structural lets the
 * component be driven by a fake in tests without a terminal and avoids importing Pi internals.
 */

import type { AgentState } from "../agent-status.ts";
import type { OddProgressSource, WorkspaceTagState } from "../odd/index.ts";

export type { AgentState };

/** Status shown for a workspace in the manager. */
export type ManagerStatus = "active" | "suspended" | "archived" | "missing";

/** Cleanup scope: the current project or every project in the durable registry. */
export type CleanupScope = "project" | "global";
export type CleanupMode = "clean" | "force";

/** The list the panel shows: live work by default, the paused and retired ones on demand. */
export type Pane = "workspaces" | "sessions";

/** Tag filter scope cycled with `F`: `in progress` (default), `finished`, `unfinished`, `all`. */
export type WorkspaceTagFilter = "in progress" | "finished" | "unfinished" | "all";

/** Panel tag totals: every manageable workspace is in progress, finished or unfinished. */
export interface WorkspacePanelTagCounts {
  "in progress": number;
  finished: number;
  unfinished: number;
}

/** ODD progress shown for a workspace: current shared progress or a retained snapshot. */
export interface OddRow {
  path: string;
  /** "2/3 tasks", or "unknown" when the document could not be parsed or read. */
  progress: string;
  source: OddProgressSource | "unknown";
}

/** ODD identity shown on a session row; never invents counts for a past conversation. */
export interface SessionOddView {
  kind: "current" | "unknown";
  text: string;
}

export interface SessionRow {
  id: string;
  name: string;
  /** Another live Pi is running this conversation; its state is why the dot turns orange. */
  live?: "working" | "blocked" | null;
  /** Another live Pi has this conversation open, idle or not: it cannot be resumed or deleted. */
  open?: boolean;
  lastActivityAt: number;
  odd: SessionOddView;
  isCurrent: boolean;
}

export interface WorkspaceRow {
  /** Row-unique id: the registry workspace id, suffixed with `#<oddPath>` on per-ODD rows. */
  id: string;
  /** Real registry workspace id this row belongs to; worktree-targeting actions use it, never `id`. */
  workspaceId?: string;
  /** The single ODD document this row presents, or null for a no-ODD/primary row. */
  oddPath?: string | null;
  /** Per-document rail label for an ODD row (document title, disambiguated); falls back to displayName. */
  label?: string;
  displayName: string;
  /**
   * The project's own checkout, drawn as a row so its conversations stay reachable. It is not a
   * managed worktree: nothing is renamed, suspended, archived or cleaned from it.
   */
  isPrimaryCheckout?: boolean;
  /**
   * Primary-checkout write claim (S5): the session that claimed the checkout for writing and the
   * branch it moved to, if any. Null when unclaimed; absent on rows that never carried one.
   */
  primaryClaim?: { sessionId: string; branch: string | null } | null;
  /** Repository (project) the workspace belongs to; grouped by the panel (S11). */
  repositoryId?: string;
  /** ODD title the row is labelled with, or null when the workspace owns no ODD. */
  oddTitle?: string | null;
  /** Isolated worker worktrees summarised under this row instead of listed (S6). */
  delegationCount?: number;
  /** A live Pi has this workspace open (any state): the row's dot says so, and nothing else. */
  open?: boolean;
  /** Gentle Shell agent state for the row's cwd, matched by realpath. Kept for callers that ask. */
  agentState?: AgentState;
  /** Session holding the writer lease, or null when no lease is held. */
  leaseOwnerSessionId?: string | null;
  /** True when another session holds the lease and its agent state is idle (legacy field; the panel now blocks and shows ⚠). */
  takeoverIdle?: boolean;
  status: ManagerStatus;
  provenance: string;
  /** A worktree Git knows that this registry has no record of (created outside the plugin). */
  unmanaged?: boolean;
  branch: string | null;
  path: string;
  /** Closed workspace: worktree path removed, record/ODD/sessions kept; Enter restores it. */
  closed?: boolean;
  /**
   * Tag state computed by the core (S14). The panel derives three buckets from it: `finished`
   * when the ODD is done (open or closed), `unfinished` when the worktree is closed and the
   * ODD is not finished, otherwise `in progress`. The primary checkout carries no tag.
   */
  tags?: WorkspaceTagState;
  /** Whether the recorded directory is still on disk; a restore recreates it when it is not. */
  directoryExists: boolean;
  /** null when Git state could not be read. */
  dirty: boolean | null;
  /** Line and commit counts against the worktree's base; a zero field is not shown. */
  changes?: { added: number; removed: number; ahead: number; behind: number };
  /** Lease description, or null when no lease is held. */
  lease: string | null;
  lastActivityAt: number;
  sessionCount: number;
  pendingMove: string | null;
  odds: readonly OddRow[];
  sessions: readonly SessionRow[];
  isCurrent: boolean;
}

/**
 * A retained worker result still waiting for the parent's decision (S12). Integrating and
 * discarding are the same two actions the `candidate_changes` tool exposes.
 */
export interface PendingIntegrationRow {
  id: string;
  status: string;
  role: string;
  /** Parent workspace id; absent only in old fixtures. */
  parentWorkspaceId?: string | null;
  /** Short task label recorded for the delegation that produced this candidate. */
  taskLabel?: string | null;
  /** Parent workspace the retained change would be applied to. */
  workspaceName: string;
  /** Child worktree holding the retained change; null when it was already removed. */
  childPath: string | null;
}

/** One project (repository): its name is the primary checkout's directory name. */
export interface ProjectRow {
  id: string;
  name: string;
  isCurrent: boolean;
  workspaceCount: number;
}

export interface ManagerData {
  repositoryId: string | null;
  /** Every project in the registry, current first. */
  projects?: readonly ProjectRow[];
  currentWorkspaceId: string | null;
  sessionId: string;
  loadedAt: number;
  workspaces: readonly WorkspaceRow[];
  /** Retained results awaiting a decision, shown whatever the scope. */
  integrations: readonly PendingIntegrationRow[];
  /** Set when the manager cannot show live data; the view renders it as a readable message. */
  unavailable: string | null;
}

export interface ManagerViewState {
  /** Projects opened in the all-projects view; every project starts folded. */
  expandedProjects?: readonly string[] | undefined;
  pane: Pane;
  workspaceIndex: number;
  sessionIndex: number;
  /** False lists the session's project only; true lists every project as its own section. */
  allProjects: boolean;
  /** Tag filter scope cycled by `F`: in progress (default), finished, unfinished, all. */
  tagFilter?: WorkspaceTagFilter;
  /** Live search text; while it is non-empty it matches across every tab of the chosen scope. */
  search?: string;
  /** Selected candidate row in the sessions pane, or null/absent when a conversation is selected. */
  candidateIndex?: number | null;
}

/** Result of one manager action. Errors are values so the UI can show them instead of throwing. */
export interface ActionResult {
  ok: boolean;
  message: string;
}

export interface CleanupActionResult extends ActionResult {
  /** Opaque plan produced by the preview and consumed by execution. */
  token?: unknown;
}

/** Everything the manager can change. Every call is explicit; selection alone never calls one. */
export interface ManagerActions {
  /** Restore a closed/archived workspace from its recorded branch and revision. */
  restoreWorkspace?(workspaceId: string): Promise<ActionResult>;
  /** Open the focused workspace's ODD in the `/odd` panel. */
  openOdd?(oddPath: string, workspace?: WorkspaceRow): Promise<ActionResult>;
  /** Open one candidate's isolated worktree in `/files` to inspect its retained changes. */
  inspectCandidate?(integrationId: string, childPath: string | null): Promise<ActionResult>;
  /** Open a worktree row directly in `/files` to review its files and changes. */
  openWorkspaceFiles?(workspace: WorkspaceRow): Promise<ActionResult>;
  /** Switch into a workspace: its latest conversation, or a new one when it has none. */
  resumeSession(sessionId: string): Promise<ActionResult>;
  renameSession(sessionId: string, displayName: string): Promise<ActionResult>;
  deleteSession(sessionId: string): Promise<ActionResult>;
  previewCleanup(scope: CleanupScope, mode?: CleanupMode): Promise<CleanupActionResult>;
  executeCleanup(scope: CleanupScope, token: unknown, mode?: CleanupMode): Promise<ActionResult>;
  /** Preview removing exactly one worktree row (managed id or `unmanaged:<path>`). */
  previewWorktreeRemoval(target: string): Promise<CleanupActionResult>;
  deleteWorktree(target: string, token: unknown): Promise<ActionResult>;
  /** What integrating or discarding this retained result would do, with the changed files. */
  inspectIntegration(integrationId: string): Promise<ActionResult>;
  /** Apply the retained change to its parent worktree. Never commits. */
  integrateIntegration(integrationId: string): Promise<ActionResult>;
  /** Drop the retained change. */
  discardIntegration(integrationId: string): Promise<ActionResult>;
  /**
   * Take over a workspace whose writer lease another session holds idle: releases a dead owner's
   * lease through the registry, and refuses — naming the exact command a human must run — when
   * the owner is still alive. Optional so partial hosts keep compiling.
   */
  takeoverLease?(workspaceId: string): Promise<ActionResult>;
  reload(allProjects?: boolean): Promise<ManagerData>;
}

/** Foreground theme tokens the manager uses. */
export type ManagerTheme = {
  fg(
    color:
      | "accent"
      | "border"
      | "customMessageLabel"
      | "muted"
      | "dim"
      | "success"
      | "warning"
      | "error"
      | "text"
      | "toolTitle",
    text: string,
  ): string;
  bold(text: string): string;
  /** Background band for the selected row; a host without it falls back to the marker alone. */
  bg?(color: "selectedBg", text: string): string;
};

export interface ManagerTui {
  requestRender(): void;
  terminal?: { rows?: number; columns?: number } | undefined;
}

export interface ManagerKeybindings {
  matches(data: string, keybinding: string): boolean;
}

/** A Pi TUI component: renders lines for a width and receives terminal input. */
export interface ManagerComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
  /** Release timers (live refresh, notices); the host calls it when the panel closes. */
  dispose?: () => void;
  /** Current view state (filter, pane, selection); exposed for tests and the action bar. */
  state(): ManagerViewState;
  /** Resolves when no manager action is in flight. */
  settled(): Promise<void>;
}

export type ManagerComponentResult = ManagerComponent | Promise<ManagerComponent>;

/** The `ctx.ui.custom()` factory signature. */
export type ManagerComponentFactory = (
  tui: ManagerTui,
  theme: ManagerTheme,
  keybindings: ManagerKeybindings,
  done: (value?: unknown) => void,
) => ManagerComponentResult;

/** The slice of `ctx.ui` the manager needs; `custom` is optional because not every host has it. */
export interface ManagerCustomUi {
  custom?<T>(factory: ManagerComponentFactory, options?: unknown): Promise<T | undefined>;
}
