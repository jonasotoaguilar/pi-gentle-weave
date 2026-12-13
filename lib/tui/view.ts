/**
 * Pure rendering for the `/workspace` manager (PRD 4.6).
 *
 * `renderManager` turns loaded data plus view state into terminal lines: a tab strip, then two
 * columns with an independent scroll window each (a single column below `NARROW_WIDTH`), theme
 * colors from the active Pi theme, explicit empty states and a legend that only offers what the
 * focused row can do. It reads no files and mutates nothing, so a render can never change
 * workspace state.
 *
 * The list is the session's project, on the tab the user picked. `allProjects` widens it to every
 * project, each drawn as its own bordered section.
 */

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { tabOf } from "./status.ts";
import {
  type ExternalRow,
  type ManagerData,
  type ManagerStatus,
  type ManagerTheme,
  type ManagerViewState,
  type PendingIntegrationRow,
  type SessionRow,
  TABS,
  type Tab,
  type WorkspaceRow,
} from "./types.ts";

export const NARROW_WIDTH = 60;
export const DEFAULT_VIEWPORT = 8;
const COLUMN_GAP = " │ ";

export type ManagerEntry =
  | { kind: "managed"; workspace: WorkspaceRow }
  | { kind: "recovery"; workspace: WorkspaceRow }
  | { kind: "external"; external: ExternalRow }
  | { kind: "integration"; integration: PendingIntegrationRow };

/** Structured list row, painted by the column once its width is known. */
export interface EntryRow {
  glyph: string;
  role: Parameters<ManagerTheme["fg"]>[0];
  name: string;
  tail: string;
}

export interface EntryLine {
  text: string;
  row?: EntryRow;
  /** Index into the entry list, or null for a heading/hint line. */
  index: number | null;
  /** Part of a project section drawn as a card (all-projects scope). */
  box?: "top" | "row" | "bottom";
  /** Section title, on the top line of a card. */
  title?: { name: string; count: number };
}

export interface EntryList {
  entries: ManagerEntry[];
  lines: EntryLine[];
}

const TAB_LABELS: Record<Tab, string> = {
  active: "Active",
  suspended: "Suspended",
  archived: "Archived",
  external: "External",
};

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

/** Row label: the ODD title when the workspace owns an ODD, with the workspace name kept. */
export function workspaceLabel(workspace: WorkspaceRow): string {
  return (workspace.oddTitle ?? null) === null
    ? workspace.displayName
    : `${workspace.oddTitle} · ${workspace.displayName}`;
}

const AGENT_GLYPH: Record<string, { glyph: string; role: EntryRow["role"] }> = {
  working: { glyph: "●", role: "success" },
  blocked: { glyph: "◐", role: "warning" },
  idle: { glyph: "○", role: "muted" },
};

/**
 * State glyph of one row: archived/missing keep `×`; otherwise the Gentle Shell agent state for
 * the row's cwd drives it (`●` working, `◐` blocked, `○` idle — including no status file), and
 * rows loaded before agent state existed fall back to the lifecycle glyph.
 */
export function workspaceGlyph(workspace: WorkspaceRow): { glyph: string; role: EntryRow["role"] } {
  if (workspace.status === "archived" || workspace.status === "missing") {
    return ROW_GLYPH[workspace.status];
  }
  if (workspace.agentState !== undefined)
    return AGENT_GLYPH[workspace.agentState] ?? ROW_GLYPH[workspace.status];
  return ROW_GLYPH[workspace.status];
}

function workspaceRow(workspace: WorkspaceRow, now: number): EntryRow {
  const { glyph, role } = workspaceGlyph(workspace);
  const label = workspaceLabel(workspace);
  return {
    glyph,
    role,
    name: workspace.isCurrent ? `${label} · current` : label,
    tail: formatAge(now, workspace.lastActivityAt),
  };
}

/** Search matches a workspace label, its display name, or its ODD title. */
export function matchesSearch(workspace: WorkspaceRow, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  const label = workspaceLabel(workspace).toLowerCase();
  return (
    label.includes(needle) ||
    workspace.displayName.toLowerCase().includes(needle) ||
    (workspace.oddTitle ?? "").toLowerCase().includes(needle)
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

export interface TabInfo {
  tab: Tab;
  count: number;
}

/**
 * The tabs worth showing, with their counts in the chosen scope. Active is always there; every
 * other tab appears only when it has something, or while it is the open one.
 */
export function visibleTabs(
  data: ManagerData,
  view: Pick<ManagerViewState, "tab" | "allProjects">,
): TabInfo[] {
  const scoped = inScope(data, view);
  const count = (tab: Tab): number =>
    tab === "external"
      ? data.externals.length
      : scoped.filter((workspace) => tabOf(workspace.status) === tab).length;
  const present = (tab: Tab): boolean =>
    tab === "external" ? data.externals.length > 0 || data.externalStatus !== null : count(tab) > 0;
  return TABS.filter((tab) => tab === "active" || tab === view.tab || present(tab)).map((tab) => ({
    tab,
    count: count(tab),
  }));
}

/** The neighbouring tab in `direction`, or the same tab at either end (no wrap). */
export function adjacentTab(
  data: ManagerData,
  view: Pick<ManagerViewState, "tab" | "allProjects">,
  direction: -1 | 1,
): Tab {
  const tabs = visibleTabs(data, view).map((info) => info.tab);
  const index = tabs.indexOf(view.tab);
  return tabs[Math.min(Math.max(index + direction, 0), tabs.length - 1)] ?? view.tab;
}

/** The tab the panel opens on: the current workspace's own, else the first that has rows. */
export function initialTab(data: ManagerData): Tab {
  const current = data.workspaces.find(
    (workspace) => workspace.id === data.currentWorkspaceId || workspace.isCurrent,
  );
  if (current !== undefined) return tabOf(current.status);
  const scoped = inScope(data, { allProjects: false });
  return (
    (["active", "suspended", "archived"] as const).find((tab) =>
      scoped.some((workspace) => tabOf(workspace.status) === tab),
    ) ?? "active"
  );
}

/**
 * Selectable rows in render order for the open tab: the tab's workspaces (as cards per project
 * when every project is shown), then, on Active, the retained results waiting for a decision.
 */
export function visibleEntries(
  data: ManagerData,
  view: Pick<ManagerViewState, "tab" | "allProjects" | "search">,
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
    box?: EntryLine["box"],
  ): void => {
    lines.push({
      text,
      index: entries.length,
      ...(row === undefined ? {} : { row }),
      ...(box === undefined ? {} : { box }),
    });
    entries.push(entry);
  };

  const search = (view.search ?? "").trim();

  if (view.tab === "external") {
    if (data.externalStatus !== null) heading(data.externalStatus);
    for (const external of data.externals) {
      push({ kind: "external", external }, `~ ${external.path}`, {
        glyph: "~",
        role: "muted",
        name: external.path,
        tail: external.detached ? "detached" : (external.branch ?? "detached"),
      });
    }
    return { entries, lines };
  }

  const members = inScope(data, view).filter(
    (workspace) => tabOf(workspace.status) === view.tab && matchesSearch(workspace, search),
  );
  const entryFor = (workspace: WorkspaceRow): ManagerEntry =>
    view.tab === "archived" ? { kind: "recovery", workspace } : { kind: "managed", workspace };
  const row = (workspace: WorkspaceRow): EntryRow => ({
    ...workspaceRow(workspace, now),
    ...(workspace.status === "missing" ? { tail: "missing" } : {}),
  });
  // ODD rows first, then the rest (loader order within each part).
  const ordered = (list: WorkspaceRow[]): WorkspaceRow[] => [
    ...list.filter((w) => (w.oddTitle ?? null) !== null || w.odds.length > 0),
    ...list.filter((w) => (w.oddTitle ?? null) === null && w.odds.length === 0),
  ];

  if (members.length === 0) {
    heading(
      search !== ""
        ? `no workspace matches "${search}"`
        : view.tab === "active"
          ? "no active workspaces · N creates one"
          : `no ${view.tab} workspaces`,
    );
  } else if (view.allProjects) {
    for (const project of projectsOf(data)) {
      const own = ordered(members.filter((w) => projectIdOf(data, w) === project.id));
      if (own.length === 0) continue;
      lines.push({
        text: project.name,
        index: null,
        box: "top",
        title: { name: project.name, count: own.length },
      });
      for (const workspace of own) {
        push(entryFor(workspace), workspaceSummary(workspace, now), row(workspace), "row");
      }
      lines.push({ text: "", index: null, box: "bottom" });
    }
  } else {
    for (const workspace of ordered(members)) {
      push(entryFor(workspace), workspaceSummary(workspace, now), row(workspace));
    }
  }

  if (view.tab === "active" && data.integrations.length > 0) {
    heading(`Pending integrations (${data.integrations.length})`);
    for (const integration of data.integrations) {
      push(
        { kind: "integration", integration },
        `⟳ ${integration.workspaceName} · ${integration.role} · ${integration.status}`,
        {
          glyph: "⟳",
          role: "warning",
          name: `${integration.workspaceName} · ${integration.role}`,
          tail: integration.status,
        },
      );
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
}

type Role = Parameters<ManagerTheme["fg"]>[0];

/** Rows the body adds around the list viewport (detail block of the right column). */
export const BODY_EXTRA_ROWS = 10;
const DETAIL_ROWS = 7;
const MIN_BODY_ROWS = 7;

/** Rows the workspace list shows: the whole body minus one scroll hint. */
export const workspaceWindow = (viewport: number): number => viewport + BODY_EXTRA_ROWS - 1;

/** Rows the conversation list shows: what the detail block leaves under it. */
export const sessionWindow = (viewport: number): number => Math.max(1, viewport - 1);

const paint = (theme: ManagerTheme, role: Role, text: string): string => theme.fg(role, text);
const keyCap = (theme: ManagerTheme, text: string): string => theme.bold(theme.fg("accent", text));

/** Frame title: the panel name and, muted, the scope of the list. */
export function frameTitle(
  data: ManagerData,
  view: ManagerViewState,
): { title: string; subtitle: string } {
  const project = view.allProjects ? "all projects" : (currentProjectName(data) ?? "");
  return { title: "Workspaces", subtitle: project };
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
function bodyHeight(input: RenderInput, list: EntryList): number {
  const ceiling = (input.viewport ?? DEFAULT_VIEWPORT) + BODY_EXTRA_ROWS;
  const sessions = Math.max(
    0,
    ...list.entries.map((entry) =>
      entry.kind === "managed" || entry.kind === "recovery" ? entry.workspace.sessions.length : 0,
    ),
  );
  const needed = Math.max(list.lines.length, DETAIL_ROWS + sessions + 1);
  return Math.min(ceiling, Math.max(MIN_BODY_ROWS, needed));
}

/**
 * The tab strip: the open tab bold, the others muted, each with its count. A `‹` or `›` at an end
 * says another tab lies that way, so the arrow keys need no legend entry.
 */
function tabStrip(input: RenderInput): string {
  const { theme, data, view } = input;
  const tabs = visibleTabs(data, view);
  const index = tabs.findIndex((info) => info.tab === view.tab);
  const parts = tabs.map((info) => {
    const label = `${TAB_LABELS[info.tab]} ${info.count}`;
    return info.tab === view.tab
      ? theme.bold(paint(theme, "accent", label))
      : paint(theme, "muted", label);
  });
  const before = index > 0 ? `${paint(theme, "dim", "‹")} ` : "  ";
  const after = index < tabs.length - 1 ? ` ${paint(theme, "dim", "›")}` : "";
  const strip = `${before}${parts.join("   ")}${after}`;
  // How to leave sits at the right edge of this row, where there is room, not in the legend.
  const leave = "esc close";
  const room = input.width - visibleWidth(strip);
  return room > leave.length + 2
    ? `${strip}${" ".repeat(room - leave.length)}${paint(theme, "dim", leave)}`
    : strip;
}

export function renderManager(input: RenderInput): string[] {
  const { data, view, width, theme } = input;
  const list = visibleEntries(data, view, input.now);
  const focused = selectedEntry(list, view.workspaceIndex);
  const lines: string[] = [];

  if (data.unavailable !== null) {
    lines.push(paint(theme, "warning", `manager unavailable: ${data.unavailable}`));
    lines.push(paint(theme, "dim", "Esc closes this manager."));
    return finish(lines, width);
  }

  const bodyRows = bodyHeight(input, list);
  lines.push(tabStrip(input));
  if (width < NARROW_WIDTH) {
    lines.push(
      ...fitRows(
        view.pane === "workspaces"
          ? workspaceColumn(input, list, focused, width)
          : sessionColumn(input, focused, width),
        bodyRows,
      ),
    );
  } else {
    const leftWidth = Math.max(24, Math.floor((width - COLUMN_GAP.length) * 0.46));
    const rightWidth = Math.max(10, width - leftWidth - COLUMN_GAP.length);
    const left = fitRows(workspaceColumn(input, list, focused, leftWidth), bodyRows);
    const right = fitRows(sessionColumn(input, focused, rightWidth), bodyRows);
    const rule = paint(theme, "border", "│");
    for (let row = 0; row < bodyRows; row += 1) {
      lines.push(
        `${pad(left[row] ?? "", leftWidth)} ${rule} ${truncateToWidth(right[row] ?? "", rightWidth, "…")}`,
      );
    }
  }

  lines.push(paint(theme, "border", "─".repeat(width)));
  lines.push(...footerLines(input, focused));
  if (input.busy === true) lines.push(paint(theme, "dim", "working…"));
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

function listRow(
  theme: ManagerTheme,
  width: number,
  row: { glyph: string; role: Role; name: string; tail: string },
  selected: boolean,
): string {
  const room = Math.max(1, width - 2);
  const tail = row.tail === "" ? "" : clip(row.tail, Math.max(0, room - 6), "");
  const tailWidth = tail === "" ? 0 : visibleWidth(tail) + 1;
  const name = clip(row.name, Math.max(1, room - 2 - tailWidth));
  const gap = Math.max(1, room - 2 - visibleWidth(name) - visibleWidth(tail));
  const glyph = paint(theme, row.role, row.glyph);
  const label = selected ? theme.bold(paint(theme, "text", name)) : paint(theme, "text", name);
  const marker = selected ? keyCap(theme, "▸") : " ";
  const line = `${marker} ${glyph} ${label}${" ".repeat(gap)}${paint(theme, "dim", tail)}`;
  const fill = " ".repeat(Math.max(0, width - 4 - visibleWidth(name) - gap - visibleWidth(tail)));
  return selected && theme.bg !== undefined ? theme.bg("selectedBg", `${line}${fill}`) : line;
}

/** Top edge of a project card: its name on the left, the count on the right. */
function cardTop(theme: ManagerTheme, width: number, title: { name: string; count: number }) {
  const count = String(title.count);
  const name = clip(title.name, Math.max(1, width - visibleWidth(count) - 8));
  const dashes = "─".repeat(Math.max(1, width - visibleWidth(name) - visibleWidth(count) - 8));
  return (
    paint(theme, "border", "╭─ ") +
    theme.bold(paint(theme, "text", name)) +
    paint(theme, "border", ` ${dashes} `) +
    paint(theme, "dim", count) +
    paint(theme, "border", " ─╮")
  );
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
  // A card sits one column in from each edge, so sections read as separate blocks.
  const card = Math.max(12, width - 2);
  const edge = paint(theme, "border", "│");
  const content = list.lines.map((line) => {
    if (line.box === "top" && line.title !== undefined) {
      return ` ${cardTop(theme, card, line.title)}`;
    }
    if (line.box === "bottom") {
      return ` ${paint(theme, "border", `╰${"─".repeat(card - 2)}╯`)}`;
    }
    if (line.index === null) return paint(theme, "muted", line.text);
    const entry = list.entries[line.index];
    const selected = entry === focused && view.pane === "workspaces";
    const row = line.row ?? { glyph: "·", role: "dim" as const, name: line.text, tail: "" };
    if (line.box === "row") {
      return ` ${edge} ${listRow(theme, card - 4, row, selected)} ${edge}`;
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
  const head = `${label.padEnd(9)}`;
  return `${paint(theme, "dim", head)}${truncateToWidth(value, Math.max(1, width - head.length), "…")}`;
}

/** Keep the tail of a long path: the end is what tells two worktrees apart. */
function tailPath(path: string, width: number): string {
  if (visibleWidth(path) <= width) return path;
  return `…${path.slice(path.length - Math.max(1, width - 1))}`;
}

function sessionColumn(input: RenderInput, focused: ManagerEntry | null, width: number): string[] {
  const { theme, view, now } = input;
  const viewport = input.viewport ?? DEFAULT_VIEWPORT;
  const lines: string[] = [];
  if (focused?.kind === "external") {
    lines.push(theme.bold(paint(theme, "customMessageLabel", "Unmanaged worktree")));
    lines.push(fact(theme, "branch", focused.external.branch ?? "detached", width));
    lines.push(fact(theme, "path", tailPath(focused.external.path, Math.max(1, width - 9)), width));
    lines.push(paint(theme, "dim", "not tracked: no sessions, nothing to manage from here"));
    return lines;
  }
  if (focused?.kind === "integration") {
    lines.push(
      paint(
        theme,
        "muted",
        `retained ${focused.integration.role} result for ${focused.integration.workspaceName} · child worktree: ${focused.integration.childPath ?? "already removed"}`,
      ),
    );
    lines.push(
      paint(theme, "dim", "integrating never commits; both choices remove the child worktree"),
    );
    return lines;
  }
  const workspace = focused === null ? null : focused.workspace;
  if (workspace === null) {
    lines.push(paint(theme, "muted", "(select a workspace to see its conversations)"));
    return lines;
  }

  const state = workspaceGlyph(workspace);
  const dirty = workspace.dirty === null ? "state unknown" : workspace.dirty ? "dirty" : "clean";
  const stateWord = workspace.agentState ?? workspace.status;
  lines.push(theme.bold(paint(theme, "customMessageLabel", workspaceLabel(workspace))));
  if (workspace.status === "missing") {
    lines.push(`${paint(theme, state.role, state.glyph)} directory missing`);
  } else if (workspace.status !== "archived") {
    // An archived workspace has no live directory: its tab already says what it is.
    lines.push(
      `${paint(theme, state.role, state.glyph)} ${stateWord} ${paint(theme, "dim", `· ${dirty}`)}`,
    );
  }
  if ((workspace.delegationCount ?? 0) > 0) {
    const count = workspace.delegationCount ?? 0;
    lines.push(
      fact(theme, "delegations", `${count} ${count === 1 ? "delegation" : "delegations"}`, width),
    );
  }
  lines.push(fact(theme, "branch", workspace.branch ?? "detached", width));
  if (workspace.lease !== null) lines.push(fact(theme, "lease", workspace.lease, width));
  lines.push(fact(theme, "activity", formatAge(now, workspace.lastActivityAt), width));
  lines.push(fact(theme, "path", tailPath(workspace.path, Math.max(1, width - 9)), width));
  if (workspace.pendingMove !== null) {
    lines.push(paint(theme, "warning", `pending move: ${workspace.pendingMove}`));
  }
  if (workspace.odds.length > 0) {
    const shown = workspace.odds.slice(0, 2);
    for (const [index, odd] of shown.entries()) {
      const source = odd.source === "historical_snapshot" ? "snapshot" : odd.source;
      lines.push(
        fact(theme, index === 0 ? "ODD" : "", `${odd.path} ${odd.progress} (${source})`, width),
      );
    }
    if (workspace.odds.length > shown.length) {
      lines.push(fact(theme, "", `+${workspace.odds.length - shown.length} more`, width));
    }
  }

  const selectedSessionId = workspace.sessions[view.sessionIndex]?.id ?? null;
  const sessionCount = workspace.sessions.length === 0 ? null : workspace.sessions.length;
  lines.push(
    view.pane === "sessions"
      ? `${keyCap(theme, "Sessions")}  ${paint(theme, "muted", String(sessionCount ?? ""))}`
      : sectionHeader(theme, "Sessions", sessionCount),
  );

  const sessionLines =
    workspace.sessions.length === 0
      ? [paint(theme, "dim", "  none yet")]
      : workspace.sessions.map((session) => sessionLine(input, session, selectedSessionId, width));
  const window = windowLines(
    sessionLines,
    view.pane === "sessions"
      ? scrollOffset(
          input.offsets.sessions,
          view.sessionIndex,
          sessionWindow(viewport),
          sessionLines.length,
        )
      : input.offsets.sessions,
    sessionWindow(viewport),
  );
  const block: string[] = [];
  if (window.above > 0) block.push(paint(theme, "dim", `  ↑ ${window.above} more above`));
  block.push(...window.lines);
  if (window.below > 0) block.push(paint(theme, "dim", `  ↓ ${window.below} more below`));

  return [...lines, ...block];
}

function sessionLine(
  input: RenderInput,
  session: SessionRow,
  selectedSessionId: string | null,
  width: number,
): string {
  const { view, theme, now } = input;
  const selected = view.pane === "sessions" && selectedSessionId === session.id;
  const name = session.isCurrent ? `${session.name} · current` : session.name;
  return listRow(
    theme,
    width,
    {
      glyph: session.isCurrent ? "●" : "·",
      role: session.isCurrent ? "success" : "dim",
      name,
      tail:
        session.odd.kind === "current"
          ? `${formatAge(now, session.lastActivityAt)} · ODD ${session.odd.text}`
          : formatAge(now, session.lastActivityAt),
    },
    selected,
  );
}

/**
 * The legend follows focus and stays short: first what the selected row can do, then the few
 * keys that always work. Arrows and Esc are not listed; the tab strip shows its own arrows.
 */
export function actionLegend(view: ManagerViewState, focused: ManagerEntry | null): string[] {
  if (view.pane === "sessions") {
    const selected =
      focused === null || focused.kind === "external" || focused.kind === "integration"
        ? null
        : (focused.workspace.sessions[view.sessionIndex] ?? null);
    const resume = selected !== null && !selected.isCurrent ? ["Enter resume"] : [];
    return [[...resume, "N new", "R rename", "Tab back"].join(" · ")];
  }
  const general = [
    "N new",
    view.allProjects ? "A this project" : "A all projects",
    "/ search",
    "C cleanup",
  ].join(" · ");
  const own = ((): string[] => {
    if (focused === null || focused.kind === "external") return [];
    if (focused.kind === "integration") return ["I integrate", "X discard"];
    if (focused.kind === "recovery") return ["Enter restore"];
    const { workspace } = focused;
    return [
      workspace.takeoverIdle === true ? "Enter take over" : "Enter open",
      "R rename",
      `S ${workspace.status === "suspended" ? "activate" : "suspend"}`,
      "D archive",
    ];
  })();
  return own.length === 0 ? [general] : [own.join(" · "), general];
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

/** A legend row: the key in the accent role and bold, its description muted. */
function legendRow(theme: ManagerTheme, line: string): string {
  return line
    .split(" · ")
    .map((entry) => {
      const space = entry.indexOf(" ");
      if (space < 0) return keyCap(theme, entry);
      return `${keyCap(theme, entry.slice(0, space))}${paint(theme, "muted", entry.slice(space))}`;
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
    lines.push(legendRow(theme, "Enter confirm · Esc cancel"));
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
    lines.push(legendRow(theme, "↑/↓ select · Enter continue · Esc cancel"));
    return lines;
  }
  const confirm = input.confirm;
  if (confirm !== null && confirm !== undefined) {
    for (const line of wrapTextWithAnsi(`? ${confirm.message}`, input.width)) {
      lines.push(paint(theme, "warning", line));
    }
    lines.push(legendRow(theme, "y/Enter confirm · n/Esc cancel"));
    return lines;
  }
  for (const bar of actionLegend(view, focused)) {
    for (const line of wrapHints(bar, input.width)) lines.push(legendRow(theme, line));
  }
  const notice = input.notice;
  if (notice !== null && notice !== undefined) {
    lines.push(paint(theme, notice.ok ? "success" : "warning", notice.message));
  }
  return lines;
}
