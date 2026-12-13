/**
 * Pure rendering for the `/workspace` manager (PRD 4.6).
 *
 * `renderManager` turns loaded data plus view state into terminal lines: two columns with an
 * independent scroll window each, a responsive single-column layout below `NARROW_WIDTH`, theme
 * colors from the active Pi theme, explicit empty states and a focus-dependent action bar. It reads
 * no files and mutates nothing, so a render can never change workspace state.
 */

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { matchesStatusFilter } from "./status.ts";
import type {
  ExternalRow,
  ManagerData,
  ManagerStatus,
  ManagerTheme,
  ManagerViewState,
  PendingIntegrationRow,
  ProjectRow,
  SessionRow,
  StatusFilter,
  WorkspaceRow,
} from "./types.ts";

export const NARROW_WIDTH = 60;
export const DEFAULT_VIEWPORT = 8;
const COLUMN_GAP = " │ ";

export type ManagerEntry =
  | { kind: "project"; project: ProjectRow }
  | { kind: "managed"; workspace: WorkspaceRow }
  | { kind: "pinned"; workspace: WorkspaceRow }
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
  /** Index into the entry list, or null for a group header/hint line. */
  index: number | null;
}

export interface EntryList {
  entries: ManagerEntry[];
  lines: EntryLine[];
}

const FILTER_LABELS: Record<StatusFilter, string> = {
  active: "Active",
  provisional: "Provisional",
  suspended: "Suspended",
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
  provisional: { glyph: "◐", role: "warning" },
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

const AGENT_GLYPH: Record<string, { glyph: string; role: EntryRow["role"]; rank: number }> = {
  working: { glyph: "●", role: "success", rank: 4 },
  blocked: { glyph: "◐", role: "warning", rank: 3 },
  idle: { glyph: "○", role: "muted", rank: 2 },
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

/** Highest member state of a project, so a collapsed group never hides a working workspace (S11). */
export function projectGlyph(workspaces: readonly WorkspaceRow[]): {
  glyph: string;
  role: EntryRow["role"];
} {
  const rankOf = (glyph: string): number =>
    glyph === "●" ? 4 : glyph === "◐" ? 3 : glyph === "○" ? 2 : 1;
  let best: { glyph: string; role: EntryRow["role"] } = { glyph: "×", role: "dim" };
  for (const workspace of workspaces) {
    const candidate = workspaceGlyph(workspace);
    if (rankOf(candidate.glyph) > rankOf(best.glyph)) best = candidate;
  }
  return best;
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

/**
 * Selectable rows in render order: pinned current workspace, the filtered status group, unmanaged
 * externals when toggled, then the independent archived/missing recovery group.
 */
export interface ProjectGroup {
  project: ProjectRow;
  workspaces: WorkspaceRow[];
}

/**
 * Workspaces grouped by project (S11), current project first. Data without a projects list
 * (built by older callers and test fixtures) synthesises the session's single project.
 */
export function projectGroups(data: ManagerData): ProjectGroup[] {
  if (data.projects !== undefined && data.projects.length > 0) {
    const fallbackId =
      data.repositoryId ??
      data.projects.find((project) => project.isCurrent)?.id ??
      data.projects[0]?.id ??
      "project";
    return data.projects.map((project) => ({
      project,
      workspaces: data.workspaces.filter(
        (workspace) => (workspace.repositoryId ?? fallbackId) === project.id,
      ),
    }));
  }
  const current =
    data.workspaces.find(
      (workspace) => workspace.id === data.currentWorkspaceId || workspace.isCurrent,
    ) ?? null;
  const id = current?.repositoryId ?? data.repositoryId ?? "project";
  return [
    {
      project: {
        id,
        name:
          data.repositoryId !== null && current === null
            ? "project"
            : (current?.displayName ?? "project"),
        isCurrent: true,
        workspaceCount: data.workspaces.length,
      },
      workspaces: [...data.workspaces],
    },
  ];
}

/** Projects that start collapsed: every non-current project (S11). */
export function defaultCollapsedProjectIds(data: ManagerData): string[] {
  return projectGroups(data)
    .filter((group) => !group.project.isCurrent && group.project.id !== data.repositoryId)
    .map((group) => group.project.id);
}

/** Search matches a workspace label, its display name, or its ODD title (S11). */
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

export interface VisibleEntriesOptions {
  collapsedProjectIds?: readonly string[] | undefined;
  search?: string | undefined;
}

export function visibleEntries(
  data: ManagerData,
  filter: StatusFilter,
  showExternals: boolean,
  now: number,
  options: VisibleEntriesOptions = {},
): EntryList {
  const entries: ManagerEntry[] = [];
  const lines: EntryLine[] = [];
  const group = (text: string): void => {
    lines.push({ text, index: null });
  };
  const push = (entry: ManagerEntry, text: string, row?: EntryRow): void => {
    lines.push({ text, index: entries.length, ...(row === undefined ? {} : { row }) });
    entries.push(entry);
  };

  const search = (options.search ?? "").trim();
  const searching = search !== "";
  const recovery = data.workspaces.filter(
    (workspace) => workspace.status === "archived" || workspace.status === "missing",
  );
  const matched = data.workspaces.filter(
    (workspace) =>
      workspace.status !== "archived" &&
      workspace.status !== "missing" &&
      matchesStatusFilter(workspace.status, filter),
  );
  const current =
    data.workspaces.find(
      (workspace) => workspace.id === data.currentWorkspaceId || workspace.isCurrent,
    ) ?? null;
  const pinCurrent =
    !searching &&
    current !== null &&
    (current.status === "active" ||
      current.status === "provisional" ||
      current.status === "suspended") &&
    !matched.includes(current);

  if (pinCurrent && current !== null) {
    group("pinned current workspace (outside the selected filter)");
    push(
      { kind: "pinned", workspace: current },
      workspaceSummary(current, now),
      workspaceRow(current, now),
    );
  }

  if (data.workspaces.length === 0) {
    group("no managed workspaces in this repository · press N to create one");
  } else {
    // Grouped by project (S11): current project first and expanded, the others one row
    // until expanded. While searching, groups with a match auto-expand instead.
    const collapsed = new Set(options.collapsedProjectIds ?? defaultCollapsedProjectIds(data));
    let shown = 0;
    for (const { project, workspaces } of projectGroups(data)) {
      const members = searching
        ? workspaces.filter((workspace) => matchesSearch(workspace, search))
        : workspaces.filter(
            (workspace) =>
              workspace.status !== "archived" &&
              workspace.status !== "missing" &&
              matchesStatusFilter(workspace.status, filter),
          );
      const expanded = searching ? members.length > 0 : !collapsed.has(project.id);
      if (!searching && members.length === 0 && workspaces.length === 0) continue;
      if (searching && members.length === 0) continue;
      const count = searching ? members.length : project.workspaceCount || workspaces.length;
      const glyph = projectGlyph(searching ? members : workspaces);
      push(
        { kind: "project", project },
        `${expanded ? "▾" : "▸"} ${project.name} · ${count} ${count === 1 ? "workspace" : "workspaces"}`,
        {
          glyph: glyph.glyph,
          role: glyph.role,
          name: `${expanded ? "▾" : "▸"} ${project.name}`,
          tail: `${count} ${count === 1 ? "workspace" : "workspaces"}`,
        },
      );
      if (!expanded) continue;
      // Inside a project, ODD rows come first, then the rest (loader order within each part).
      const oddMembers = members.filter(
        (workspace) => (workspace.oddTitle ?? null) !== null || workspace.odds.length > 0,
      );
      const plainMembers = members.filter(
        (workspace) => (workspace.oddTitle ?? null) === null && workspace.odds.length === 0,
      );
      for (const workspace of [...oddMembers, ...plainMembers]) {
        push(
          { kind: "managed", workspace },
          workspaceSummary(workspace, now),
          workspaceRow(workspace, now),
        );
        shown += 1;
      }
    }
    if (!searching && shown === 0 && !pinCurrent) {
      group(`no ${filter} workspaces · F cycles the status filter`);
    }
    if (searching && shown === 0) {
      group(`no workspace matches "${search}"`);
    }
  }

  if (data.integrations.length > 0) {
    group(`Pending integrations (${data.integrations.length})`);
    for (const integration of data.integrations) {
      push(
        { kind: "integration", integration },
        `⟳ ${integration.workspaceName} · ${integration.role} · ${integration.status} · I integrate · X discard`,
      );
    }
  }

  if (showExternals) {
    group(`Unmanaged external worktrees (${data.externals.length})`);
    if (data.externalStatus !== null) {
      group(data.externalStatus);
    } else if (data.externals.length === 0) {
      group("no unmanaged external worktrees in this repository");
    }
    for (const external of data.externals) {
      push(
        { kind: "external", external },
        `~ ${external.path} ${
          external.detached ? "[detached]" : `[${external.branch ?? "detached"}]`
        } · adoption required`,
      );
    }
  }

  if (!searching && recovery.length > 0) {
    group(`Archived / missing (${recovery.length})`);
    for (const workspace of recovery) {
      const action =
        workspace.status === "archived"
          ? "Enter restores it from its recorded branch and revision"
          : "Enter reports why it cannot be restored";
      push({ kind: "recovery", workspace }, `${workspaceSummary(workspace, now)} · ${action}`, {
        ...workspaceRow(workspace, now),
        tail: workspace.status,
      });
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
const DETAIL_ROWS = 10;
const MIN_BODY_ROWS = 18;

/** Rows the workspace list shows: the whole body minus one scroll hint. */
export const workspaceWindow = (viewport: number): number => viewport + BODY_EXTRA_ROWS - 1;

/** Rows the conversation list shows: what the detail block leaves under it. */
export const sessionWindow = (viewport: number): number => Math.max(1, viewport - 1);

const paint = (theme: ManagerTheme, role: Role, text: string): string => theme.fg(role, text);
const keyCap = (theme: ManagerTheme, text: string): string => theme.bold(theme.fg("accent", text));

/** Frame title: the panel name and, muted, where the user is and what the list shows. */
export function frameTitle(
  data: ManagerData,
  view: ManagerViewState,
): { title: string; subtitle: string } {
  const current =
    data.workspaces.find(
      (workspace) => workspace.id === data.currentWorkspaceId || workspace.isCurrent,
    )?.displayName ?? null;
  const shown = data.workspaces
    .filter((workspace) => workspace.status !== "archived" && workspace.status !== "missing")
    .filter((workspace) => matchesStatusFilter(workspace.status, view.filter)).length;
  const parts = [
    `${FILTER_LABELS[view.filter]} ${shown}`,
    ...(view.showExternals ? ["externals"] : []),
    current === null ? "primary checkout" : current,
  ];
  return { title: "Workspaces", subtitle: parts.join(" · ") };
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
    heading.subtitle === undefined || room < 4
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

/** The filter the panel opens on: the current workspace's own status, else the first with rows. */
export function initialFilter(data: ManagerData): StatusFilter {
  const current = data.workspaces.find(
    (workspace) => workspace.id === data.currentWorkspaceId || workspace.isCurrent,
  );
  if (current !== undefined) {
    const own = (["active", "provisional", "suspended"] as const).find((filter) =>
      matchesStatusFilter(current.status, filter),
    );
    if (own !== undefined) return own;
  }
  const has = (filter: StatusFilter): boolean =>
    data.workspaces.some((workspace) => matchesStatusFilter(workspace.status, filter));
  return (["active", "provisional", "suspended"] as const).find(has) ?? "active";
}

/** Fit a body to exactly `rows` lines so the panel keeps one height while the lists change. */
function fitRows(lines: string[], rows: number): string[] {
  const fitted = lines.slice(0, rows);
  while (fitted.length < rows) fitted.push("");
  return fitted;
}

/**
 * Body height: what the longest list needs, between a floor and the room the host gave, computed
 * from the data alone so the panel does not change height as the selection moves.
 */
function bodyHeight(input: RenderInput, list: EntryList): number {
  const ceiling = (input.viewport ?? DEFAULT_VIEWPORT) + BODY_EXTRA_ROWS;
  const sessions = Math.max(
    0,
    ...input.data.workspaces.map((workspace) => workspace.sessions.length),
  );
  const needed = Math.max(list.lines.length + 1, DETAIL_ROWS + sessions + 1);
  return Math.min(ceiling, Math.max(MIN_BODY_ROWS, needed));
}

export function renderManager(input: RenderInput): string[] {
  const { data, view, width, theme } = input;
  const list = visibleEntries(data, view.filter, view.showExternals, input.now, {
    collapsedProjectIds: input.view.collapsedProjectIds,
    search: input.view.search,
  });
  const focused = selectedEntry(list, view.workspaceIndex);
  const lines: string[] = [];

  if (data.unavailable !== null) {
    lines.push(paint(theme, "warning", `manager unavailable: ${data.unavailable}`));
    lines.push(paint(theme, "dim", "Esc closes this manager."));
    return finish(lines, width);
  }

  const bodyRows = bodyHeight(input, list);
  if (width < NARROW_WIDTH) {
    lines.push(
      paint(theme, "dim", `narrow view: showing the ${view.pane} pane · Tab switches panes`),
    );
    lines.push(
      ...fitRows(
        view.pane === "workspaces"
          ? workspaceColumn(input, list, focused, width)
          : sessionColumn(input, focused, width),
        bodyRows,
      ),
    );
  } else {
    const leftWidth = Math.max(24, Math.floor((width - COLUMN_GAP.length) * 0.42));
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

/** A section header in the IDE vocabulary: `▾ NAME  count`. */
function sectionHeader(theme: ManagerTheme, name: string, count: number | null): string {
  const suffix = count === null ? "" : `  ${count}`;
  return paint(theme, "muted", `▾ ${name}${suffix}`);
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
    if (line.index === null) return paint(theme, "muted", line.text);
    const entry = list.entries[line.index];
    const selected = entry === focused && view.pane === "workspaces";
    return listRow(
      theme,
      width,
      line.row ?? { glyph: "·", role: "dim", name: line.text, tail: "" },
      selected,
    );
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
    lines.push(paint(theme, "muted", "unmanaged external worktree; sessions are not tracked here"));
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
      paint(
        theme,
        "dim",
        "I integrates it into the parent worktree and never commits · X discards it",
      ),
    );
    return lines;
  }
  if (focused?.kind === "project") {
    lines.push(theme.bold(paint(theme, "customMessageLabel", focused.project.name)));
    lines.push(fact(theme, "workspaces", String(focused.project.workspaceCount), width));
    lines.push(
      paint(
        theme,
        "dim",
        "Enter expands or collapses this project; sessions belong to a workspace inside it",
      ),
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
  lines.push(
    `${paint(theme, state.role, state.glyph)} ${stateWord} ${paint(theme, "dim", `· ${dirty}`)}`,
  );
  if ((workspace.delegationCount ?? 0) > 0) {
    const count = workspace.delegationCount ?? 0;
    lines.push(
      fact(theme, "delegations", `${count} ${count === 1 ? "delegation" : "delegations"}`, width),
    );
  }
  lines.push(fact(theme, "branch", workspace.branch ?? "detached", width));
  lines.push(fact(theme, "lease", workspace.lease ?? "none", width));
  lines.push(fact(theme, "activity", formatAge(now, workspace.lastActivityAt), width));
  lines.push(fact(theme, "path", tailPath(workspace.path, Math.max(1, width - 9)), width));
  if (workspace.pendingMove !== null) {
    lines.push(paint(theme, "warning", `pending move: ${workspace.pendingMove}`));
  }
  if (workspace.odds.length === 0) {
    lines.push(fact(theme, "ODD", "none bound", width));
  } else {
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
  lines.push(
    view.pane === "sessions"
      ? `${keyCap(theme, "▾ Sessions")}  ${paint(theme, "muted", String(workspace.sessions.length))}`
      : sectionHeader(theme, "Sessions", workspace.sessions.length),
  );

  const sessionLines =
    workspace.sessions.length === 0
      ? [paint(theme, "dim", "  (no conversations recorded for this workspace)")]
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
 * The key legend follows focus; a session row never advertises workspace-only actions, a group
 * row offers expand/collapse instead of Enter-to-switch, and an external row only the keys the
 * panel actually honours there.
 */
export function actionLegend(view: ManagerViewState, focused: ManagerEntry | null): string[] {
  if (view.pane === "sessions") {
    const selected =
      focused === null ||
      focused.kind === "external" ||
      focused.kind === "integration" ||
      focused.kind === "project"
        ? null
        : (focused.workspace.sessions[view.sessionIndex] ?? null);
    const resume = selected !== null && !selected.isCurrent ? ["Enter resume"] : [];
    return [
      [
        "N new conversation",
        ...resume,
        "R rename conversation",
        "Tab workspaces",
        "Esc close",
      ].join(" · "),
    ];
  }
  if (focused?.kind === "project") {
    return ["Enter expand/collapse · / search · Tab sessions · Esc close"];
  }
  if (focused?.kind === "integration") {
    return ["I integrate (never commits) · X discard · F filter · Tab sessions · Esc close"];
  }
  if (focused?.kind === "external") {
    return ["F filter · A externals · / search · Esc close"];
  }
  if (focused?.kind === "recovery") {
    return ["N new · F filter · A externals · Enter restore · C cleanup · / search · Esc close"];
  }
  if (focused === null) {
    return ["N new · F filter · A externals · C cleanup · / search · Esc close"];
  }
  const lifecycle = [
    "N new",
    "F filter",
    "A externals",
    `S ${focused.workspace.status === "suspended" ? "activate" : "suspend"}`,
    "/ search",
  ].join(" · ");
  const enter =
    focused.kind === "managed" && focused.workspace.takeoverIdle === true
      ? "Enter take over"
      : "Enter open";
  const operations = [
    enter,
    "R rename",
    "D archive",
    "C cleanup",
    "Tab sessions",
    "Esc close",
  ].join(" · ");
  return [lifecycle, operations];
}

/** Plain explanatory lines under the legend; never painted as keys. */
export function actionHints(view: ManagerViewState, focused: ManagerEntry | null): string[] {
  if (view.pane === "sessions") return [];
  if (focused?.kind === "integration") {
    return [
      `${focused.integration.workspaceName} · ${focused.integration.role} · ${focused.integration.status}`,
      "both decisions remove the child worktree once the retained change is settled",
    ];
  }
  if (focused?.kind === "project") {
    return [
      "project group · Enter expands or collapses it; a collapsed group still shows its busiest member's state",
    ];
  }
  if (focused?.kind === "external") {
    return ["external worktree · adoption required before managed operations"];
  }
  if (focused?.kind === "recovery") {
    return ["recovery item · Enter restores an archived workspace; nothing is deleted"];
  }
  return [];
}

/** Legend plus hints as plain lines. */
export function actionBar(view: ManagerViewState, focused: ManagerEntry | null): string[] {
  return [...actionLegend(view, focused), ...actionHints(view, focused)];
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
  for (const hint of actionHints(view, focused)) {
    for (const line of wrapHints(hint, input.width)) lines.push(paint(theme, "dim", line));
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
