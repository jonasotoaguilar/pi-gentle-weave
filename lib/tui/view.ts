/**
 * Pure rendering for the `/workspace` manager (PRD 4.6).
 *
 * `renderManager` turns loaded data plus view state into terminal lines: one header line with the
 * scope and its counts, then a reserved one-line message row, then a rail of workspaces and the
 * detail of the selected one, with a legend that only offers what the focus can do. It reads no
 * files and mutates nothing, so a render can never change workspace state.
 *
 * The rail is the session's project and its live workspaces. `A` widens it to every project, each
 * drawn as its own card, and `H` swaps the live workspaces for the paused, archived and missing
 * ones, in the scope that is on.
 */

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { primaryTagState, tagState, type WorkspaceTagState } from "../odd/index.ts";
import type {
  ManagerData,
  ManagerStatus,
  ManagerTheme,
  ManagerViewState,
  PendingIntegrationRow,
  SessionRow,
  WorkspacePanelTagCounts,
  WorkspaceRow,
  WorkspaceTagFilter,
} from "./types.ts";

export const NARROW_WIDTH = 60;
export const DEFAULT_VIEWPORT = 8;
const COLUMN_GAP = " │ ";

export type ManagerEntry =
  | { kind: "project"; project: { id: string; name: string }; count: number; expanded: boolean }
  | { kind: "managed"; workspace: WorkspaceRow };

/** Structured list row, painted by the column once its width is known. */
export interface EntryRow {
  glyph: string;
  role: Parameters<ManagerTheme["fg"]>[0];
  name: string;
  tail: string;
  /** The current row: marked by the accent colour, never by a word at the end of its name. */
  current?: boolean;
  /** A small live marker right after the name (a folded project holding an open session). */
  mark?: { glyph: string; role: Parameters<ManagerTheme["fg"]>[0] };
  /** Explicit state word right after the name, so state is never colour alone (unfinished rows). */
  tag?: { text: string; role: Parameters<ManagerTheme["fg"]>[0] };
}

export interface EntryLine {
  text: string;
  row?: EntryRow;
  /** Index into the entry list, or null for a heading/hint line. */
  index: number | null;
  /** Part of a project section drawn as a card (all-projects scope). */
  /** A one-row section header (`▾ name  count`) instead of a framed group. */
  section?: { name: string; count: number };
  /** A row under a section header, inset by two columns so the hierarchy reads. */
  indented?: boolean;
  /** Section title, on the top line of a card. */
  title?: { name: string; count: number };
}

export interface EntryList {
  entries: ManagerEntry[];
  lines: EntryLine[];
}

/** Relative age for last-activity columns; deterministic for a given clock. */
export function formatAge(now: number, timestamp: number): string {
  if (timestamp <= 0) return "never";
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function workspaceSummary(workspace: WorkspaceRow, now: number): string {
  const branch = workspace.branch ?? "detached";
  const current = workspace.isCurrent ? " · current" : "";
  const sessions = workspace.sessionCount === 1 ? "session" : "sessions";
  return `${workspaceLabel(workspace)} [${workspace.status}] ${branch} · ${
    workspace.sessionCount
  } ${sessions} · ${formatAge(now, workspace.lastActivityAt)}${current}`;
}

const ROW_GLYPH: Record<ManagerStatus, { glyph: string; role: EntryRow["role"] }> = {
  active: { glyph: "●", role: "success" },
  suspended: { glyph: "○", role: "muted" },
  archived: { glyph: "×", role: "dim" },
  missing: { glyph: "×", role: "error" },
};

/**
 * Row label: a per-ODD row names its ODD document (its `label`); every other row is only
 * the worktree name. The branch lives in the detail column.
 */
export function workspaceLabel(workspace: WorkspaceRow): string {
  return workspace.label ?? workspace.displayName;
}

/** The real registry workspace id a row targets, when it carries one (per-ODD rows do). */
export function targetWorkspaceId(workspace: WorkspaceRow): string {
  return workspace.workspaceId ?? workspace.id;
}

/**
 * Whether a row belongs to the current project. `/files` only reviews the current project's
 * worktrees, so rows of another project carry no `enter files` hint and Enter is a no-op.
 */
export function workspaceInCurrentProject(
  workspace: WorkspaceRow,
  currentRepositoryId: string | null | undefined,
): boolean {
  if (currentRepositoryId === undefined) return true;
  if (workspace.repositoryId === undefined) return true;
  return workspace.repositoryId === currentRepositoryId;
}

/** Tag state of a row: computed by the loader from core tags, fallback for partial rows. */
export function tagsOf(workspace: WorkspaceRow): WorkspaceTagState {
  if (workspace.tags !== undefined) return workspace.tags;
  if (workspace.isPrimaryCheckout === true) return primaryTagState();
  const close =
    workspace.closed === true || workspace.status === "archived" || workspace.status === "missing";
  return tagState(close, false);
}

/**
 * Whether the worktree path is gone (closed): the detail close fact row and Enter-to-restore
 * key off this core signal. A closed, not-finished workspace is panel-tagged `unfinished`;
 * there is never a separate `close` tag.
 */
export function isClosedWorkspace(workspace: WorkspaceRow): boolean {
  return workspace.closed === true || tagsOf(workspace).close;
}

/** The three panel buckets: `finished`, `unfinished` (closed + not finished), `in progress`. */
export type WorkspacePanelTag = "in progress" | "finished" | "unfinished";

/**
 * Panel bucket of a row: `finished` when every ODD task is done (open or closed — a
 * closed+finished workspace stays `finished`); `unfinished` when the worktree is closed and
 * not finished; otherwise `in progress`. The primary checkout carries no tag (`null`).
 */
export function panelTagOf(workspace: WorkspaceRow): WorkspacePanelTag | null {
  if (workspace.isPrimaryCheckout === true) return null;
  if (tagsOf(workspace).finished) return "finished";
  if (isClosedWorkspace(workspace)) return "unfinished";
  return "in progress";
}

function isUnfinishedWorkspace(workspace: WorkspaceRow): boolean {
  return panelTagOf(workspace) === "unfinished";
}

/**
 * State glyph of one row: archived/missing keep `×`; otherwise the Gentle Shell agent state for
 * the row's cwd drives it (`●` working, `◐` blocked, `○` idle — including no status file), and
 * rows loaded before agent state existed fall back to the lifecycle glyph.
 */
export function workspaceGlyph(workspace: WorkspaceRow): { glyph: string; role: EntryRow["role"] } {
  const tags = tagsOf(workspace);
  // The workspace colour derives from its session rows (S5): blue only when a session
  // row is current; `workspace.isCurrent` alone never paints the row accent.
  const hasCurrentSession = workspace.sessions.some((session) => session.isCurrent === true);
  // The colour is the only thing state changes; the glyph keeps naming what kind of row it is.
  const liveRole: EntryRow["role"] = hasCurrentSession
    ? "accent"
    : workspace.open === true
      ? "warning"
      : "muted";
  const role: EntryRow["role"] = hasCurrentSession
    ? "accent"
    : workspace.open
      ? "warning"
      : tags.finished
        ? "customMessageLabel"
        : "muted";
  // The project's own checkout is not a worktree: it carries the checkout glyph, not a dot.
  if (workspace.isPrimaryCheckout === true) return { glyph: "⌂", role: liveRole };
  // A worktree nobody registered: listed like any other, marked as outside the plugin's records.
  if (workspace.unmanaged === true) return { glyph: "◇", role };
  if (workspace.status === "archived" || workspace.status === "missing") {
    return ROW_GLYPH[workspace.status];
  }
  // Every finished tick shares the finished tag's role, whatever the row's open/closed/current
  // state; the selection band, not the tick colour, marks focus.
  if (tags.finished) return { glyph: "✓", role: "customMessageLabel" };
  // Unfinished keeps the usual open/idle glyph family, painted in the `error` role; the
  // list row and the detail chip both carry the explicit `unfinished` word, never colour alone.
  if (isUnfinishedWorkspace(workspace)) {
    return {
      glyph: workspace.open === true || hasCurrentSession ? "●" : "○",
      role: "error",
    };
  }
  return workspace.open === true || hasCurrentSession ? { glyph: "●", role } : { glyph: "○", role };
}

function workspaceRow(workspace: WorkspaceRow, now: number): EntryRow {
  const { glyph, role } = workspaceGlyph(workspace);
  const label = workspaceLabel(workspace);
  return {
    glyph,
    role,
    name: label,
    // The accent is the whole marker: a row that says "current" in words repeats what the colour
    // and the glyph already carry.
    current: workspace.isCurrent,
    // Every unfinished list row names its state in words, selected or not; the detail
    // chip alone would leave a non-selected row colour-only. The word uses `error`.
    ...(isUnfinishedWorkspace(workspace)
      ? { tag: { text: "unfinished", role: "error" as const } }
      : {}),
    tail: formatAge(now, workspace.lastActivityAt),
  };
}

/**
 * Branch movement and line deltas, each number in its own role, in the order the panel shows:
 * commits behind main, commits ahead, lines added, lines removed (`↓39 · ↑2 · +25 · -4`).
 * A zero field is not shown at all.
 */
function changeLine(theme: ManagerTheme, changes: NonNullable<WorkspaceRow["changes"]>): string {
  const parts: string[] = [];
  if (changes.behind > 0) parts.push(paint(theme, "warning", `↓${changes.behind}`));
  if (changes.ahead > 0) parts.push(paint(theme, "accent", `↑${changes.ahead}`));
  if (changes.added > 0) parts.push(paint(theme, "success", `+${changes.added}`));
  if (changes.removed > 0) parts.push(paint(theme, "error", `-${changes.removed}`));
  return parts.join(paint(theme, "dim", " · "));
}

/** Search matches a workspace label, its display name, or its ODD title. */
function termMatches(text: string, term: string): boolean {
  let position = 0;
  for (const character of term) {
    const found = text.indexOf(character, position);
    if (found < 0) return false;
    position = found + 1;
  }
  return true;
}

/** Space-separated terms are AND; each matches as a fzf-style subsequence of a searchable field. */
export function matchesSearch(workspace: WorkspaceRow, query: string): boolean {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return true;
  const fields = [
    workspaceLabel(workspace).toLowerCase(),
    workspace.displayName.toLowerCase(),
    (workspace.oddTitle ?? "").toLowerCase(),
    (workspace.oddPath ?? "").toLowerCase(),
  ];
  return terms.every((term) => fields.some((field) => termMatches(field, term)));
}

/** Whether another live Pi session or lease is working in this worktree. */
export function workspaceSessionBusy(workspace: WorkspaceRow): boolean {
  return (
    workspace.lease !== null ||
    workspace.sessions.some((session) => session.open === true) ||
    (workspace.open === true && workspace.isCurrent !== true)
  );
}

type ScopeView = Pick<ManagerViewState, "allProjects">;

const projectIdOf = (data: ManagerData, workspace: WorkspaceRow): string =>
  workspace.repositoryId ?? data.repositoryId ?? "project";

/** Workspaces in the chosen scope: the session's project, or every project. */
function inScope(data: ManagerData, view: ScopeView): WorkspaceRow[] {
  if (view.allProjects || data.repositoryId === null) return [...data.workspaces];
  return data.workspaces.filter((workspace) => projectIdOf(data, workspace) === data.repositoryId);
}

/** Projects in display order: the data's own order (current first), or the single implicit one. */
function projectsOf(data: ManagerData): Array<{ id: string; name: string }> {
  if (data.projects !== undefined && data.projects.length > 0) return [...data.projects];
  return [{ id: data.repositoryId ?? "project", name: "project" }];
}

/** Name of the session's project, or null when the data does not say. */
export function currentProjectName(data: ManagerData): string | null {
  const projects = data.projects ?? [];
  return (
    projects.find((project) => project.isCurrent || project.id === data.repositoryId)?.name ?? null
  );
}

const manageableRow = (workspace: WorkspaceRow): boolean =>
  workspace.status === "active" || workspace.closed === true;

function manageableRows(
  data: ManagerData,
  view: Pick<ManagerViewState, "allProjects">,
): WorkspaceRow[] {
  return inScope(data, view).filter(manageableRow);
}

function matchesTagFilter(workspace: WorkspaceRow, filter: WorkspaceTagFilter): boolean {
  // The untagged primary checkout stays listed under every filter; it is the entry point.
  if (workspace.isPrimaryCheckout === true) return true;
  if (filter === "all") return true;
  return panelTagOf(workspace) === filter;
}

/** Counts the header states: the panel tag totals of the active scope (S18). */
export function listCounts(
  data: ManagerData,
  view: Pick<ManagerViewState, "allProjects">,
): { shown: number; tags: WorkspacePanelTagCounts } {
  const rows = manageableRows(data, view);
  const tags: WorkspacePanelTagCounts = { "in progress": 0, finished: 0, unfinished: 0 };
  for (const row of rows) {
    const tag = panelTagOf(row);
    if (tag !== null) tags[tag] += 1;
  }
  return { shown: rows.length, tags };
}

/**
 * Selectable rows in render order: the workspaces of the current list (as cards per project when
 * every project is shown), then, among the live ones, the retained results waiting for a decision.
 */
export function visibleEntries(
  data: ManagerData,
  view: Pick<ManagerViewState, "allProjects" | "search" | "expandedProjects" | "tagFilter">,
  now: number,
): EntryList {
  const entries: ManagerEntry[] = [];
  const lines: EntryLine[] = [];
  const heading = (text: string): void => {
    lines.push({ text, index: null });
  };
  const push = (
    entry: ManagerEntry,
    text: string,
    row?: EntryRow,
    section?: EntryLine["section"],
    indented?: boolean,
  ): void => {
    lines.push({
      text,
      index: entries.length,
      ...(row === undefined ? {} : { row }),
      ...(section === undefined ? {} : { section }),
      ...(indented === true ? { indented: true } : {}),
    });
    entries.push(entry);
  };

  const search = (view.search ?? "").trim();

  // Archived and suspended records are tombstones, not rows: only live and closed workspaces
  // are listed, then filtered by the tag scope `F` cycles.
  const tagFilter = view.tagFilter ?? "in progress";
  const scoped = manageableRows(data, view);
  const members = scoped.filter(
    (workspace) => matchesSearch(workspace, search) && matchesTagFilter(workspace, tagFilter),
  );
  const entryFor = (workspace: WorkspaceRow): ManagerEntry => ({ kind: "managed", workspace });
  const row = (workspace: WorkspaceRow): EntryRow => ({
    ...workspaceRow(workspace, now),
    ...(workspace.status === "missing" ? { tail: "missing" } : {}),
  });
  // ODD rows first, then the rest (loader order within each part).
  // The project's own checkout leads its project; after it the ODD worktrees, then the rest.
  // Within one worktree's group of per-ODD rows the current row leads (stable otherwise).
  const ordered = (list: WorkspaceRow[]): WorkspaceRow[] => {
    const oddRows = list.filter(
      (w) => w.isPrimaryCheckout !== true && ((w.oddTitle ?? null) !== null || w.odds.length > 0),
    );
    const groups = new Map<string, WorkspaceRow[]>();
    for (const row of oddRows) {
      const key = targetWorkspaceId(row);
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const groupedOddRows = [...groups.values()].flatMap((group) => [
      ...group.filter((w) => w.isCurrent === true),
      ...group.filter((w) => w.isCurrent !== true),
    ]);
    return [
      ...list.filter((w) => w.isPrimaryCheckout === true),
      ...groupedOddRows,
      ...list.filter(
        (w) => w.isPrimaryCheckout !== true && (w.oddTitle ?? null) === null && w.odds.length === 0,
      ),
    ];
  };

  if (members.length === 0) {
    heading(
      search !== ""
        ? `no workspace matches "${search}"`
        : scoped.length === 0
          ? "no workspaces"
          : `no ${tagFilter} workspaces`,
    );
  } else if (view.allProjects) {
    const expanded = view.expandedProjects ?? [];
    for (const project of projectsOf(data)) {
      const own = ordered(members.filter((w) => projectIdOf(data, w) === project.id));
      if (own.length === 0) continue;
      const open = expanded.includes(project.id);
      // A folded project says at a glance that a session is open somewhere inside it; open, the
      // circle moves to the worktree that holds it.
      const currentInside = own.some((workspace) => workspace.isCurrent === true);
      const live = currentInside || own.some((workspace) => workspace.open === true);
      // Folded projects stay one selectable row each: you pick the one to open, you do not scroll
      // a list of every workspace in every project. Folded, it carries the live circle right after
      // its name; opened, the circle moves to the worktree that holds the session.
      push({ kind: "project", project, count: own.length, expanded: open }, project.name, {
        glyph: open ? "▾" : "▸",
        role: "muted",
        name: project.name,
        tail: String(own.length),
        ...(live && !open
          ? { mark: { glyph: "●", role: currentInside ? "accent" : "warning" } }
          : {}),
      });
      if (!open) continue;
      for (const workspace of own) {
        push(
          entryFor(workspace),
          workspaceSummary(workspace, now),
          row(workspace),
          undefined,
          true,
        );
      }
    }
  } else {
    for (const workspace of ordered(members)) {
      push(entryFor(workspace), workspaceSummary(workspace, now), row(workspace));
    }
  }

  return { entries, lines };
}

export function selectedEntry(list: EntryList, index: number): ManagerEntry | null {
  return list.entries[index] ?? null;
}

/** Scroll window that keeps the selected line visible. */
export function scrollOffset(
  current: number,
  selectedLine: number,
  viewport: number,
  total: number,
): number {
  const maxOffset = Math.max(0, total - viewport);
  let offset = Math.min(Math.max(current, 0), maxOffset);
  if (selectedLine < offset) offset = selectedLine;
  if (selectedLine >= offset + viewport) offset = selectedLine - viewport + 1;
  return Math.min(Math.max(offset, 0), maxOffset);
}

function windowLines(
  lines: readonly string[],
  offset: number,
  viewport: number,
): { lines: string[]; above: number; below: number } {
  const maxOffset = Math.max(0, lines.length - viewport);
  const start = Math.min(Math.max(offset, 0), maxOffset);
  const visible = lines.slice(start, start + viewport);
  return {
    lines: visible,
    above: start,
    below: Math.max(0, lines.length - (start + visible.length)),
  };
}

/** Fit as many lines as the remaining height allows, reserving rows for scroll hints. */
function windowWithCapacity(
  lines: readonly string[],
  offset: number,
  capacity: number,
): { lines: string[]; above: number; below: number } {
  if (lines.length <= capacity) {
    return { lines: [...lines], above: 0, below: 0 };
  }
  let visible = Math.max(1, capacity - 2);
  let win = windowLines(lines, offset, visible);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const hints = (win.above > 0 ? 1 : 0) + (win.below > 0 ? 1 : 0);
    const next = Math.max(1, capacity - hints);
    if (next === visible) break;
    visible = next;
    win = windowLines(lines, offset, visible);
  }
  return win;
}

function pad(line: string, width: number): string {
  const visible = visibleWidth(line);
  return visible >= width ? truncateToWidth(line, width, "…") : line + " ".repeat(width - visible);
}

export interface RenderInput {
  data: ManagerData;
  view: ManagerViewState;
  /** Stored scroll offsets of both panes, so each keeps its own position. */
  offsets: { workspaces: number; sessions: number };
  width: number;
  theme: ManagerTheme;
  viewport?: number;
  now: number;
  prompt?: { label: string; value: string } | null;
  choice?: { title: string; options: readonly string[]; index: number } | null;
  confirm?: { message: string } | null;
  notice?: { ok: boolean; message: string } | null;
  busy?: boolean;
  /** Reading the other projects for the all-projects view. */
  loading?: boolean;
}

type Role = Parameters<ManagerTheme["fg"]>[0];

/** Rows the body adds around the list viewport (detail block of the right column). */
export const BODY_EXTRA_ROWS = 10;

/** Rows the workspace list shows: the whole body minus one scroll hint. */
export const workspaceWindow = (viewport: number): number => viewport + BODY_EXTRA_ROWS - 1;

/** Lines the detail facts above the Sessions list occupy, used to size the session window. */
export function detailHeadCount(workspace: WorkspaceRow | null): number {
  if (workspace === null) return 1;
  let rows = 1; // detail title row (the panel tag chip lives on this row; no caption line)
  if (workspace.isPrimaryCheckout !== true) {
    if (!isClosedWorkspace(workspace) && workspace.status === "missing") rows += 1;
    else if (
      !isClosedWorkspace(workspace) &&
      workspace.changes !== undefined &&
      workspace.status !== "archived"
    )
      rows += 1;
  }
  // Each row is a single ODD document: one ODD path + tasks pair, never a multi-ODD slice.
  rows += workspace.odds.length * 2;
  rows += 1; // branch
  if (workspace.isPrimaryCheckout === true) rows += 1; // primary claim
  rows += 1; // activity
  rows += 1; // path
  if (workspace.isPrimaryCheckout !== true && isClosedWorkspace(workspace)) rows += 1; // close line
  if (workspace.pendingMove !== null) rows += 1;
  rows += 1; // Sessions heading
  return rows;
}

/** Rows the conversation list shows: every body row the facts leave under them (S8/C5). */
export const sessionWindow = (viewport: number, workspace?: WorkspaceRow | null): number => {
  if (workspace === undefined || workspace === null) return Math.max(1, viewport - 1);
  return Math.max(1, viewport + BODY_EXTRA_ROWS - detailHeadCount(workspace));
};

const paint = (theme: ManagerTheme, role: Role, text: string): string => theme.fg(role, text);
const keyCap = (theme: ManagerTheme, text: string): string => theme.bold(theme.fg("accent", text));

/** Frame title: the panel name and, muted, the scope of the list. */
export function frameTitle(): { title: string; subtitle: string } {
  // The scope lives in the header line inside the frame; repeating it here would say it twice.
  return { title: "ODD Workspaces", subtitle: "" };
}

/**
 * Wrap rendered lines in a titled box. Every line is padded to the full width, because an overlay
 * only repaints the cells its lines cover: an unpadded line lets the conversation behind show
 * through next to the text.
 */
export function frameLines(
  lines: readonly string[],
  width: number,
  heading: { title: string; subtitle?: string },
  theme: ManagerTheme,
): string[] {
  const inner = Math.max(1, width - 4);
  const border = (text: string): string => paint(theme, "border", text);
  const title = truncateToWidth(` ${heading.title}`, Math.max(0, width - 5));
  const room = Math.max(0, width - 5 - visibleWidth(title));
  const subtitle =
    heading.subtitle === undefined || heading.subtitle === "" || room < 4
      ? ""
      : truncateToWidth(` · ${heading.subtitle}`, room, "…");
  const used = visibleWidth(title) + visibleWidth(subtitle);
  const top =
    border("╭─") +
    theme.bold(paint(theme, "customMessageLabel", title)) +
    paint(theme, "muted", subtitle) +
    border(` ${"─".repeat(Math.max(0, width - 4 - used))}╮`);
  const body = lines.map(
    (line) => `${border("│")} ${truncateToWidth(line, inner, "…", true)} ${border("│")}`,
  );
  return [top, ...body, border(`╰${"─".repeat(Math.max(0, width - 2))}╯`)];
}

/** Fit a body to exactly `rows` lines so the panel keeps one height while the lists change. */
function fitRows(lines: string[], rows: number): string[] {
  const fitted = lines.slice(0, rows);
  while (fitted.length < rows) fitted.push("");
  return fitted;
}

/**
 * Body height: what the open tab needs, between a floor and the room the host gave, computed from
 * the data alone so the panel does not change height as the selection moves.
 */
/**
 * The panel is always the same size: the body fills the whole height the terminal leaves, no
 * matter how many rows the list has. A box that grows and shrinks with its content jumps around
 * and makes the eye re-find everything.
 */
function bodyHeight(input: RenderInput): number {
  return (input.viewport ?? DEFAULT_VIEWPORT) + BODY_EXTRA_ROWS;
}

/**
 * The first line inside the frame: what the rail is, its scope, its counts and the way out. Said
 * once, so neither the frame title nor the legend repeats any of it.
 */
function headerLine(
  input: RenderInput,
  width: number,
  counts: { shown: number; tags: WorkspacePanelTagCounts },
): string {
  const { theme, data, view } = input;
  const scope = view.allProjects ? "all projects" : (currentProjectName(data) ?? "this project");
  // The header states the active status filter's own count; only `all` lists every total.
  const filter = view.tagFilter ?? "in progress";
  const tagParts = [
    {
      tag: "in progress",
      lbl: paint(theme, "success", `${counts.tags["in progress"]} in progress`),
    },
    {
      tag: "finished",
      lbl: paint(theme, "customMessageLabel", `${counts.tags.finished} finished`),
    },
    {
      tag: "unfinished",
      lbl: paint(theme, "error", `${counts.tags.unfinished} unfinished`),
    },
  ].filter((part) => filter === "all" || part.tag === filter);
  const tagText = tagParts.map((part) => part.lbl).join(paint(theme, "dim", " · "));
  const left =
    paint(theme, "accent", "✦ ") +
    theme.bold(paint(theme, "text", scope)) +
    paint(theme, "dim", " · ") +
    tagText;
  const leave = keyCap(theme, "esc");
  const leaveWidth = visibleWidth(leave);
  const room = width - visibleWidth(left);
  if (room <= leaveWidth + 2) return clip(left, width);
  return `${left}${" ".repeat(room - leaveWidth)}${leave}`;
}

/**
 * The one-line slot between the header and the body: errors, notices, confirmations and the busy
 * line show here, and it stays blank otherwise. The header keeps its scope and `esc` in place and
 * the panel never changes height, so feedback never jumps around or hides the title.
 */
function messageLine(input: RenderInput, width: number): string {
  const { theme } = input;
  const message =
    input.confirm !== null && input.confirm !== undefined
      ? { tone: "warning" as const, text: `? ${input.confirm.message}` }
      : input.notice !== null && input.notice !== undefined
        ? {
            tone: (input.notice.ok ? "success" : "warning") as "success" | "warning",
            text: input.notice.message,
          }
        : input.busy === true && input.loading !== true
          ? { tone: "accent" as const, text: "working…" }
          : null;
  if (message === null) return "";
  return truncateToWidth(paint(theme, message.tone, message.text), width, "…");
}

export function renderManager(input: RenderInput): string[] {
  const { data, view, width, theme } = input;
  const list = visibleEntries(data, view, input.now);
  const focused = selectedEntry(list, view.workspaceIndex);
  const lines: string[] = [];

  if (data.unavailable !== null) {
    lines.push(paint(theme, "warning", `manager unavailable: ${data.unavailable}`));
    lines.push(paint(theme, "dim", "esc closes this manager."));
    return finish(lines, width);
  }

  const bodyRows = bodyHeight(input);
  lines.push(headerLine(input, width, listCounts(data, view)));
  lines.push(messageLine(input, width));
  if (width < NARROW_WIDTH) {
    lines.push(
      ...fitRows(
        view.pane === "workspaces"
          ? workspaceColumn(input, list, focused, width)
          : sessionColumn(input, focused, width, bodyRows),
        bodyRows,
      ),
    );
  } else {
    const leftWidth = Math.max(24, Math.floor((width - COLUMN_GAP.length) * 0.42));
    const rightWidth = Math.max(10, width - leftWidth - COLUMN_GAP.length);
    const left = fitRows(workspaceColumn(input, list, focused, leftWidth), bodyRows);
    const right = fitRows(sessionColumn(input, focused, rightWidth, bodyRows), bodyRows);
    const rule = paint(theme, "border", COLUMN_GAP);
    for (let row = 0; row < bodyRows; row += 1) {
      lines.push(
        `${pad(left[row] ?? "", leftWidth)}${rule}${truncateToWidth(right[row] ?? "", rightWidth, "…")}`,
      );
    }
  }

  lines.push(paint(theme, "border", "─".repeat(width)));
  lines.push(...footerLines(input, focused));
  return finish(lines, width);
}

function finish(lines: string[], width: number): string[] {
  return lines.map((line) => truncateToWidth(line, width, "…"));
}

/** A plain section header in the detail column: `NAME  count`. */
function sectionHeader(theme: ManagerTheme, name: string, count: number | null): string {
  const suffix = count === null ? "" : `  ${count}`;
  return paint(theme, "muted", `${name}${suffix}`);
}

/**
 * One list row, measured as plain text and painted afterwards: glyph and name on the left, a muted
 * tail on the right, and a selection band plus `▸` marker when selected.
 */
/** Clip plain text: the host helper appends a reset sequence that would end a background band. */
function clip(text: string, width: number, ellipsis = "…"): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips the reset the clipper appends
  return truncateToWidth(text, width, ellipsis).replace(/\x1b\[[0-9;]*m/g, "");
}

function listRow(theme: ManagerTheme, width: number, row: EntryRow, selected: boolean): string {
  const room = Math.max(1, width - 2);
  const tail = row.tail === "" ? "" : clip(row.tail, Math.max(0, room - 6), "");
  const tailWidth = tail === "" ? 0 : visibleWidth(tail) + 1;
  const mark = row.mark === undefined ? "" : ` ${row.mark.glyph}`;
  const tag = row.tag === undefined ? "" : ` ${row.tag.text}`;
  const name = clip(
    row.name,
    Math.max(1, room - 2 - tailWidth - visibleWidth(mark) - visibleWidth(tag)),
  );
  const gap = Math.max(
    1,
    room - 2 - visibleWidth(name) - visibleWidth(mark) - visibleWidth(tag) - visibleWidth(tail),
  );
  const glyph = paint(theme, row.role, row.glyph);
  // The name never changes colour: the glyph's colour is what says whether a session is there.
  const label = `${
    selected ? theme.bold(paint(theme, "text", name)) : paint(theme, "text", name)
  }${row.mark === undefined ? "" : paint(theme, row.mark.role, mark)}${
    row.tag === undefined ? "" : ` ${paint(theme, row.tag.role, row.tag.text)}`
  }`;
  const marker = selected ? keyCap(theme, "▸") : " ";
  const line = `${marker} ${glyph} ${label}${" ".repeat(gap)}${paint(theme, "dim", tail)}`;
  const fill = " ".repeat(
    Math.max(
      0,
      width -
        4 -
        visibleWidth(name) -
        visibleWidth(mark) -
        visibleWidth(tag) -
        gap -
        visibleWidth(tail),
    ),
  );
  return selected && theme.bg !== undefined ? theme.bg("selectedBg", `${line}${fill}`) : line;
}

function workspaceColumn(
  input: RenderInput,
  list: EntryList,
  focused: ManagerEntry | null,
  width: number,
): string[] {
  const { theme, view } = input;
  // The list owns the whole height of the body: the right column spends its extra rows on details.
  const viewport = workspaceWindow(input.viewport ?? DEFAULT_VIEWPORT);
  const content = list.lines.map((line) => {
    if (line.section !== undefined) {
      const count = String(line.section.count);
      const room = Math.max(1, width - visibleWidth(count) - 4);
      const name = clip(line.section.name, room);
      const fill = " ".repeat(Math.max(1, width - visibleWidth(name) - visibleWidth(count) - 4));
      return `${paint(theme, "dim", "▾ ")}${paint(theme, "muted", name)}${fill}${paint(theme, "dim", count)} `;
    }
    if (line.index === null) return paint(theme, "muted", line.text);
    const entry = list.entries[line.index];
    const selected = entry === focused && view.pane === "workspaces";
    const row = line.row ?? { glyph: "·", role: "dim" as const, name: line.text, tail: "" };
    if (line.indented === true) {
      return `  ${listRow(theme, Math.max(8, width - 2), row, selected)}`;
    }
    return listRow(theme, width, row, selected);
  });

  const selectedLine = Math.max(
    0,
    list.lines.findIndex((line) => line.index === view.workspaceIndex),
  );
  const offset =
    view.pane === "workspaces"
      ? scrollOffset(input.offsets.workspaces, selectedLine, viewport, content.length)
      : input.offsets.workspaces;
  const window = windowLines(content, offset, viewport);
  const block: string[] = [];
  if (window.above > 0) block.push(paint(theme, "dim", `  ↑ ${window.above} more above`));
  block.push(...window.lines);
  if (window.below > 0) block.push(paint(theme, "dim", `  ↓ ${window.below} more below`));

  return block;
}

/** Aligned `label  value` row: dim label, normal value, the way the reference panels print facts. */
function fact(theme: ManagerTheme, label: string, value: string, width: number): string {
  // One explicit gap after the label column: a label as long as the column (`subagents`) still
  // reads as `label value`, never glued to its value.
  const head = `${label.padEnd(9)} `;
  return `${paint(theme, "dim", head)}${truncateToWidth(value, Math.max(1, width - head.length), "…")}`;
}

/** Keep the tail of a long path: the end is what tells two worktrees apart. */
function tailPath(path: string, width: number): string {
  if (visibleWidth(path) <= width) return path;
  return `…${path.slice(path.length - Math.max(1, width - 1))}`;
}

function tagChips(theme: ManagerTheme, workspace: WorkspaceRow): string {
  // The three panel tags: `finished`, `unfinished` (closed + not finished, error role)
  // and `in progress`. The word always shows, never colour alone. The primary checkout
  // carries no tag, so it has no chip.
  const tag = panelTagOf(workspace);
  if (tag === null) return "";
  if (tag === "finished") return paint(theme, "customMessageLabel", "✓ finished");
  if (tag === "unfinished") return paint(theme, "error", "○ unfinished");
  return paint(theme, "success", "● in progress");
}

/** Detail title row: title left, status chips right-aligned; title truncates before chips. */
function detailTitle(theme: ManagerTheme, workspace: WorkspaceRow, width: number): string {
  const leaseMark = workspace.lease !== null ? paint(theme, "warning", " ⚠") : "";
  const chips = `${tagChips(theme, workspace)}${leaseMark}`;
  const title = theme.bold(paint(theme, "customMessageLabel", workspaceLabel(workspace)));
  if (chips === "") return truncateToWidth(title, Math.max(1, width), "…");
  const chipsWidth = visibleWidth(chips);
  const room = Math.max(1, width - chipsWidth - 1);
  const left = truncateToWidth(title, room, "…");
  const gap = Math.max(1, width - visibleWidth(left) - chipsWidth);
  return `${left}${" ".repeat(gap)}${chips}`;
}

function sessionColumn(
  input: RenderInput,
  focused: ManagerEntry | null,
  width: number,
  bodyRows: number,
): string[] {
  const { data, theme, view, now } = input;
  const lines: string[] = [];
  if (input.loading === true) {
    // In the panel body, not the footer: the load is about the workspaces the panel shows.
    lines.push(paint(theme, "accent", "◐ loading workspaces and worktrees…"));
    return lines;
  }
  const workspace = focused !== null && focused.kind === "managed" ? focused.workspace : null;
  if (workspace === null) {
    lines.push(paint(theme, "muted", "(select a workspace to see its conversations)"));
    return lines;
  }

  const state = workspaceGlyph(workspace);
  lines.push(detailTitle(theme, workspace, width));
  if (workspace.isPrimaryCheckout === true) {
    // No caption: the row is called primary checkout, and a sentence repeated on every project
    // was just noise above the facts. The finished/unfinished state is the title-row tag chip
    // plus the tasks counter below, never a repeated sentence line.
  } else if (!isClosedWorkspace(workspace) && workspace.status === "missing") {
    lines.push(`${paint(theme, state.role, state.glyph)} directory missing`);
  } else if (
    !isClosedWorkspace(workspace) &&
    workspace.changes !== undefined &&
    workspace.status !== "archived"
  ) {
    lines.push(changeLine(theme, workspace.changes));
  }
  if (workspace.odds.length > 0) {
    for (const odd of workspace.odds) {
      const historical = odd.source === "historical_snapshot" ? " (snapshot)" : "";
      lines.push(fact(theme, "ODD", `${odd.path}${historical}`, width));
      const progress =
        odd.source === "unknown"
          ? "unknown"
          : odd.progress.endsWith(" tasks")
            ? odd.progress.slice(0, -" tasks".length)
            : odd.progress;
      lines.push(fact(theme, "tasks", progress, width));
    }
  }
  lines.push(fact(theme, "branch", workspace.branch ?? "detached", width));
  if (workspace.isPrimaryCheckout === true) {
    lines.push(fact(theme, "claim", primaryClaimText(theme, workspace), width));
  }
  lines.push(fact(theme, "activity", formatAge(now, workspace.lastActivityAt), width));
  lines.push(fact(theme, "path", tailPath(workspace.path, Math.max(1, width - 9)), width));
  if (workspace.isPrimaryCheckout !== true && isClosedWorkspace(workspace)) {
    // An aligned fact row like branch/activity/path: dim `close` label, warning value.
    lines.push(
      fact(
        theme,
        "close",
        paint(theme, "warning", "worktree path removed (enter to restores)"),
        width,
      ),
    );
  }
  if (workspace.pendingMove !== null) {
    lines.push(paint(theme, "warning", `pending move: ${workspace.pendingMove}`));
  }

  const candidates = candidatesOf(input.data, workspace);
  const selectedSessionId = workspace.sessions[view.sessionIndex]?.id ?? null;
  const hasSessions = workspace.sessions.length > 0;
  const hasCandidates = candidates.length > 0;
  const candidateTab = hasCandidates && ((view.candidateIndex ?? null) !== null || !hasSessions);
  const focusInside = view.pane === "sessions";

  if (!hasCandidates) {
    const sessionCount = hasSessions ? workspace.sessions.length : null;
    lines.push(
      focusInside
        ? `${keyCap(theme, "Sessions")}  ${paint(theme, "muted", String(sessionCount ?? ""))}`
        : sectionHeader(theme, "Sessions", sessionCount),
    );
  } else {
    const sessionLabel = `Sessions (${workspace.sessions.length})`;
    const candidateLabelText = `candidates (${candidates.length})`;
    const inactive = paint(theme, focusInside ? "muted" : "dim", sessionLabel);
    const sessionStyle = focusInside && !candidateTab ? keyCap(theme, sessionLabel) : inactive;
    const candidateStyle =
      focusInside && candidateTab
        ? keyCap(theme, candidateLabelText)
        : paint(theme, focusInside ? "muted" : "dim", candidateLabelText);
    lines.push(`${sessionStyle}${paint(theme, "dim", " │ ")}${candidateStyle}`);
  }

  const capacity = Math.max(1, bodyRows - lines.length);
  if (candidateTab) {
    const selectedIndex = view.candidateIndex ?? 0;
    const maxRows = capacity;
    const candidateLines = candidates.map((candidate, index) =>
      candidateLine(input, candidate, width, focusInside && selectedIndex === index),
    );
    const viewport = candidateLines.length > maxRows ? Math.max(1, maxRows - 2) : maxRows;
    const offset = Math.max(
      0,
      Math.min(
        selectedIndex - Math.floor(viewport / 2),
        Math.max(0, candidateLines.length - viewport),
      ),
    );
    const window = windowWithCapacity(candidateLines, offset, maxRows);
    const block: string[] = [];
    if (window.above > 0) block.push(paint(theme, "dim", `  ↑ ${window.above} more above`));
    block.push(...window.lines);
    if (window.below > 0) block.push(paint(theme, "dim", `  ↓ ${window.below} more below`));
    return [...lines, ...block];
  }

  const sessionLines = hasSessions
    ? workspace.sessions.map((session) =>
        sessionLine(input, session, selectedSessionId, width, workspace),
      )
    : [paint(theme, "dim", "  none yet")];
  const scrollViewport = sessionLines.length > capacity ? Math.max(1, capacity - 2) : capacity;
  const window = windowWithCapacity(
    sessionLines,
    view.pane === "sessions"
      ? scrollOffset(input.offsets.sessions, view.sessionIndex, scrollViewport, sessionLines.length)
      : input.offsets.sessions,
    capacity,
  );
  const block: string[] = [];
  if (window.above > 0) block.push(paint(theme, "dim", `  ↑ ${window.above} more above`));
  block.push(...window.lines);
  if (window.below > 0) block.push(paint(theme, "dim", `  ↓ ${window.below} more below`));

  return [...lines, ...block];
}

/** Pending retained results whose parent is this workspace (matched on the real id). */
function candidatesOf(data: ManagerData, workspace: WorkspaceRow): PendingIntegrationRow[] {
  return data.integrations.filter((integration) =>
    integration.parentWorkspaceId !== undefined
      ? integration.parentWorkspaceId === targetWorkspaceId(workspace)
      : integration.workspaceName === workspace.displayName,
  );
}

/** Short, stable name of one candidate: the child worktree directory, never a repeated role. */
export function candidateLabel(integration: PendingIntegrationRow): string {
  const taskLabel = typeof integration.taskLabel === "string" ? integration.taskLabel.trim() : "";
  if (taskLabel !== "") return taskLabel;
  const child = integration.childPath;
  const short = child
    ? (child
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop() ?? "")
    : "";
  return `candidate ${short === "" ? integration.id.slice(0, 8) : short}`;
}

function candidateLine(
  input: RenderInput,
  integration: PendingIntegrationRow,
  width: number,
  selected: boolean,
): string {
  const { theme } = input;
  return listRow(
    theme,
    width,
    {
      glyph: "○",
      role: "muted",
      name: candidateLabel(integration),
      tail: integration.status === "pending" ? "" : integration.status,
    },
    selected,
  );
}

/**
 * Primary-checkout claim fact (S5): who is implementing in the primary checkout and on which
 * claimed branch, or that nobody has claimed it yet and every session there is only exploring.
 */
function primaryClaimText(theme: ManagerTheme, workspace: WorkspaceRow): string {
  const claim = workspace.primaryClaim ?? null;
  if (claim === null) return paint(theme, "muted", "unclaimed · exploring");
  const owner =
    workspace.sessions.find((session) => session.id === claim.sessionId)?.name ?? claim.sessionId;
  const branch = claim.branch ?? workspace.branch;
  return branch === null ? `implementing · ${owner}` : `implementing · ${owner} · ${branch}`;
}

function sessionLine(
  input: RenderInput,
  session: SessionRow,
  selectedSessionId: string | null,
  width: number,
  workspace?: WorkspaceRow,
): string {
  const { view, theme, now } = input;
  const selected = view.pane === "sessions" && selectedSessionId === session.id;
  // The blue dot is the whole marker; the word "current" repeated it in every row.
  const name = session.name;
  // Primary checkout sessions (S5): the claim owner is implementing there, every other session
  // is only exploring. The word rides next to the name like the unfinished tag, never colour alone.
  const claimTag =
    workspace?.isPrimaryCheckout === true
      ? workspace.primaryClaim?.sessionId === session.id
        ? { text: "implementing", role: "accent" as const }
        : { text: "exploring", role: "muted" as const }
      : undefined;
  return listRow(
    theme,
    width,
    {
      // Blue: the conversation you are in. Orange: another live Pi has it open. Hollow: closed.
      glyph: session.isCurrent || session.open === true ? "●" : "○",
      role: session.isCurrent ? "accent" : session.open === true ? "warning" : "muted",
      name,
      ...(claimTag === undefined ? {} : { tag: claimTag }),
      // The ODD belongs to the worktree and the header already states it: repeating it on every
      // conversation inside that worktree says the same fact N times.
      tail: formatAge(now, session.lastActivityAt),
    },
    selected,
  );
}

/**
 * The legend follows focus and stays short: `⇄ altern` first at the left in every legend,
 * then what the selected row can do, then the few keys that always work. Keys are lowercase
 * words (`enter` confirm); tab and the column arrows keep working as accelerators without
 * adding entries to the legend, and no `navigate`/`move`/arrow token is advertised.
 */
export function actionLegend(
  view: ManagerViewState,
  focused: ManagerEntry | null,
  candidateCount = 0,
  currentRepositoryId: string | null | undefined = undefined,
): string[] {
  if (view.pane === "sessions") {
    const workspace = focused !== null && focused.kind === "managed" ? focused.workspace : null;
    const sessionCount = workspace !== null ? workspace.sessions.length : 0;
    const candidateTab =
      candidateCount > 0 && ((view.candidateIndex ?? null) !== null || sessionCount === 0);
    if (candidateTab) {
      return [["⇄ altern", "enter inspect", "i integrate", "x discard"].join(" · ")];
    }
    const selected = workspace === null ? null : (workspace.sessions[view.sessionIndex] ?? null);
    const usable = selected !== null && !selected.isCurrent && selected.open !== true;
    const busy = workspace !== null && workspaceSessionBusy(workspace);
    const resume = usable && !busy ? ["enter resume"] : [];
    const remove = usable ? ["x delete"] : [];
    return [["⇄ altern", ...resume, ...remove].join(" · ")];
  }
  const generalKeys = [
    "f status",
    view.allProjects ? "a this project" : "a all projects",
    "/ search",
    "c cleanup",
  ];
  const general = generalKeys.join(" · ");
  const own = ((): string[] => {
    if (focused === null) return [];
    if (focused.kind === "project") {
      return [focused.expanded ? "enter fold" : "enter open"];
    }
    const { workspace } = focused;
    const hasOdd = workspace.odds.length > 0 || (workspace.oddTitle ?? null) !== null;
    const oddHint = hasOdd ? ["o odd"] : [];
    const filesHint = workspaceInCurrentProject(workspace, currentRepositoryId)
      ? ["enter files"]
      : [];
    if (workspace.isPrimaryCheckout === true || workspace.unmanaged === true) {
      return [...filesHint, ...oddHint];
    }
    if (isClosedWorkspace(workspace)) {
      return ["enter restore", ...oddHint, "x close"];
    }
    const liveSession =
      workspace.isCurrent === true || workspace.open === true || workspace.lease !== null;
    // enter reviews the worktree in /files only for the current project's rows; sessions are
    // entered with tab/→. Suspend and archive are gone, and a workspace with a session working
    // there never offers close.
    return [...filesHint, ...oddHint, ...(liveSession ? [] : ["x close"])];
  })();
  // `⇄ altern` always leads the row's own line, spelled plainly with no destination suffix (S1,
  // S2). The two rows are fixed so moving the selection never changes the panel height: a row
  // with no actions of its own keeps row 1 as the lone `⇄ altern`.
  return [["⇄ altern", ...own].join(" · "), general];
}

/** Legend as plain lines. */
export function actionBar(view: ManagerViewState, focused: ManagerEntry | null): string[] {
  return actionLegend(view, focused);
}

/** Break a ` · ` separated hint line at a separator so no key hint is cut off at the edge. */
export function wrapHints(line: string, width: number): string[] {
  const out: string[] = [];
  let current = "";
  for (const part of line.split(" · ")) {
    const next = current === "" ? part : `${current} · ${part}`;
    if (current !== "" && visibleWidth(next) > width) {
      out.push(current);
      current = part;
    } else {
      current = next;
    }
  }
  if (current !== "") out.push(current);
  return out;
}

/** A legend row: the key bracketed in the accent role, its description muted. */
function legendRow(theme: ManagerTheme, line: string): string {
  return line
    .split(" · ")
    .map((entry) => {
      const space = entry.indexOf(" ");
      if (space < 0) return keyCap(theme, `[${entry}]`);
      return `${keyCap(theme, `[${entry.slice(0, space)}]`)}${paint(theme, "muted", entry.slice(space))}`;
    })
    .join(paint(theme, "dim", " · "));
}

function footerLines(input: RenderInput, focused: ManagerEntry | null): string[] {
  const { theme, view } = input;
  const lines: string[] = [];
  const prompt = input.prompt;
  if (prompt !== null && prompt !== undefined) {
    lines.push(
      `${paint(theme, "accent", `${prompt.label}:`)} ${prompt.value}${keyCap(theme, "▏")}`,
    );
    lines.push(legendRow(theme, "enter confirm · esc cancel"));
    return lines;
  }
  const choice = input.choice;
  if (choice !== null && choice !== undefined) {
    lines.push(paint(theme, "accent", `${choice.title}:`));
    for (const [index, option] of choice.options.entries()) {
      lines.push(
        index === choice.index
          ? `${keyCap(theme, "▸")} ${theme.bold(paint(theme, "text", option))}`
          : `  ${paint(theme, "muted", option)}`,
      );
    }
    lines.push(legendRow(theme, "↑↓ select · enter continue · esc cancel"));
    return lines;
  }
  const candidateCount =
    focused !== null && focused.kind === "managed"
      ? candidatesOf(input.data, focused.workspace).length
      : 0;
  const ordinaryLegend: string[] = [];
  for (const bar of actionLegend(view, focused, candidateCount, input.data.repositoryId ?? null)) {
    for (const line of wrapHints(bar, input.width)) {
      ordinaryLegend.push(legendRow(theme, line));
    }
  }
  const confirm = input.confirm;
  if (confirm !== null && confirm !== undefined) {
    // The summary lives in the reserved row under the header; only the keys occupy the footer.
    // Padding after them matches the ordinary legend height so confirming never resizes the panel.
    const keys = [legendRow(theme, "enter confirm · esc cancel")];
    while (keys.length < ordinaryLegend.length) keys.push("");
    return keys;
  }
  return ordinaryLegend;
}
