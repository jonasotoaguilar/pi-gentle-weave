/**
 * Pure rendering for the `/workspace` manager (PRD 4.6).
 *
 * `renderManager` turns loaded data plus view state into terminal lines: two columns with an
 * independent scroll window each, a responsive single-column layout below `NARROW_WIDTH`, theme
 * colors from the active Pi theme, explicit empty states and a focus-dependent action bar. It reads
 * no files and mutates nothing, so a render can never change workspace state.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { matchesStatusFilter } from "./status.ts";
import type {
  ExternalRow,
  ManagerData,
  ManagerTheme,
  ManagerViewState,
  PendingIntegrationRow,
  SessionRow,
  StatusFilter,
  WorkspaceRow,
} from "./types.ts";

export const NARROW_WIDTH = 60;
export const DEFAULT_VIEWPORT = 8;
const COLUMN_GAP = " │ ";

export type ManagerEntry =
  | { kind: "managed"; workspace: WorkspaceRow }
  | { kind: "pinned"; workspace: WorkspaceRow }
  | { kind: "recovery"; workspace: WorkspaceRow }
  | { kind: "external"; external: ExternalRow }
  | { kind: "integration"; integration: PendingIntegrationRow };

export interface EntryLine {
  text: string;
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
  return `${workspace.displayName} [${workspace.status}] ${branch} · ${
    workspace.sessionCount
  } ${sessions} · ${formatAge(now, workspace.lastActivityAt)}${current}`;
}

/**
 * Selectable rows in render order: pinned current workspace, the filtered status group, unmanaged
 * externals when toggled, then the independent archived/missing recovery group.
 */
export function visibleEntries(
  data: ManagerData,
  filter: StatusFilter,
  showExternals: boolean,
  now: number,
): EntryList {
  const entries: ManagerEntry[] = [];
  const lines: EntryLine[] = [];
  const group = (text: string): void => {
    lines.push({ text, index: null });
  };
  const push = (entry: ManagerEntry, text: string): void => {
    lines.push({ text, index: entries.length });
    entries.push(entry);
  };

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
    current !== null &&
    (current.status === "active" ||
      current.status === "provisional" ||
      current.status === "suspended") &&
    !matched.includes(current);

  if (pinCurrent && current !== null) {
    group("pinned current workspace (outside the selected filter)");
    push({ kind: "pinned", workspace: current }, `★ ${workspaceSummary(current, now)}`);
  }

  if (data.workspaces.length === 0) {
    group("no managed workspaces in this repository · press N to create one");
  } else {
    group(`${FILTER_LABELS[filter]} (${matched.length})`);
    for (const workspace of matched) {
      push({ kind: "managed", workspace }, workspaceSummary(workspace, now));
    }
    if (matched.length === 0) {
      group(`no ${filter} workspaces · F cycles the status filter`);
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

  if (recovery.length > 0) {
    group(`Archived / missing (${recovery.length})`);
    for (const workspace of recovery) {
      const action =
        workspace.status === "archived"
          ? "Enter restores it from its recorded branch and revision"
          : "Enter reports why it cannot be restored · recovery actions: V shows diagnostics";
      push({ kind: "recovery", workspace }, `! ${workspaceSummary(workspace, now)} · ${action}`);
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
  /** Diagnostics report lines shown in the detail column. */
  details?: readonly string[] | null;
  busy?: boolean;
}

export function renderManager(input: RenderInput): string[] {
  const { data, view, width, theme } = input;
  const list = visibleEntries(data, view.filter, view.showExternals, input.now);
  const focused = selectedEntry(list, view.workspaceIndex);
  const lines: string[] = [];

  const current =
    data.workspaces.find(
      (workspace) => workspace.id === data.currentWorkspaceId || workspace.isCurrent,
    )?.displayName ?? "primary checkout";
  lines.push(
    theme.bold(
      theme.fg(
        "accent",
        `pi-workspaces manager — filter ${FILTER_LABELS[view.filter]} · externals ${
          view.showExternals ? "shown" : "hidden"
        } · current ${current}`,
      ),
    ),
  );

  if (data.unavailable !== null) {
    lines.push(theme.fg("warning", `manager unavailable: ${data.unavailable}`));
    lines.push(theme.fg("dim", "Esc closes this manager."));
    return finish(lines, width);
  }

  if (width < NARROW_WIDTH) {
    lines.push(theme.fg("dim", `narrow view: showing the ${view.pane} pane — Tab switches panes`));
    lines.push(
      ...(view.pane === "workspaces"
        ? workspaceColumn(input, list, focused)
        : sessionColumn(input, focused)),
    );
  } else {
    const left = workspaceColumn(input, list, focused);
    const right = sessionColumn(input, focused);
    const rows = Math.max(left.length, right.length);
    const leftWidth = Math.max(24, Math.floor((width - COLUMN_GAP.length) / 2));
    const rightWidth = Math.max(10, width - leftWidth - COLUMN_GAP.length);
    for (let row = 0; row < rows; row += 1) {
      const leftLine = pad(left[row] ?? "", leftWidth);
      const rightLine = truncateToWidth(right[row] ?? "", rightWidth, "…");
      lines.push(`${leftLine}${COLUMN_GAP}${rightLine}`.trimEnd());
    }
  }

  lines.push(...footerLines(input, focused));
  if (input.busy === true) lines.push(theme.fg("dim", "working…"));
  return finish(lines, width);
}

/**
 * Wrap rendered lines in a titled box. Every line is padded to the full width, because an overlay
 * only repaints the cells its lines cover: an unpadded line lets the conversation behind show
 * through next to the text.
 */
export function frameLines(
  lines: readonly string[],
  width: number,
  title: string,
  theme: ManagerTheme,
): string[] {
  const inner = Math.max(1, width - 4);
  const head = truncateToWidth(` ${title} `, Math.max(0, width - 4));
  const border = (text: string): string => theme.fg("border", text);
  const top =
    border("╭─") +
    theme.bold(theme.fg("accent", head)) +
    border(`${"─".repeat(Math.max(0, width - 3 - visibleWidth(head)))}╮`);
  const body = lines.map(
    (line) => `${border("│")} ${truncateToWidth(line, inner, "…", true)} ${border("│")}`,
  );
  return [top, ...body, border(`╰${"─".repeat(Math.max(0, width - 2))}╯`)];
}

/** The filter the panel opens on: Active, unless only another status has workspaces to show. */
export function initialFilter(data: ManagerData): StatusFilter {
  const has = (filter: StatusFilter): boolean =>
    data.workspaces.some((workspace) => matchesStatusFilter(workspace.status, filter));
  return (["active", "provisional", "suspended"] as const).find(has) ?? "active";
}

function finish(lines: string[], width: number): string[] {
  return lines.map((line) => truncateToWidth(line, width, "…"));
}

function paneTitle(text: string, focused: boolean, theme: ManagerTheme): string {
  return focused ? theme.bold(theme.fg("accent", `▸ ${text}`)) : theme.fg("muted", `  ${text}`);
}

function workspaceColumn(
  input: RenderInput,
  list: EntryList,
  focused: ManagerEntry | null,
): string[] {
  const { theme, view } = input;
  const viewport = input.viewport ?? DEFAULT_VIEWPORT;
  const content = list.lines.map((line) => {
    if (line.index === null) return theme.fg("muted", line.text);
    const entry = list.entries[line.index];
    const selected = entry === focused && view.pane === "workspaces";
    return selected ? theme.fg("accent", `> ${line.text}`) : `  ${line.text}`;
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
  if (window.above > 0) block.push(theme.fg("dim", `(${window.above} more above)`));
  block.push(...window.lines);
  if (window.below > 0) block.push(theme.fg("dim", `(${window.below} more below)`));

  return [
    paneTitle(`Workspaces (${list.entries.length})`, view.pane === "workspaces", theme),
    ...block,
  ];
}

function sessionColumn(input: RenderInput, focused: ManagerEntry | null): string[] {
  const { theme, view, now } = input;
  const viewport = input.viewport ?? DEFAULT_VIEWPORT;
  const lines: string[] = [];
  const details = input.details;
  if (details !== null && details !== undefined) {
    lines.push(paneTitle("Diagnostics", false, theme));
    for (const line of details.slice(0, viewport + 2)) lines.push(line);
    if (details.length > viewport + 2) {
      lines.push(theme.fg("dim", `(${details.length - viewport - 2} more lines)`));
    }
    return lines;
  }

  if (focused?.kind === "external") {
    lines.push(theme.fg("muted", "unmanaged external worktree; sessions are not tracked here"));
    return lines;
  }
  if (focused?.kind === "integration") {
    lines.push(
      theme.fg(
        "muted",
        `retained ${focused.integration.role} result for ${focused.integration.workspaceName} · child worktree: ${focused.integration.childPath ?? "already removed"}`,
      ),
    );
    lines.push(
      theme.fg("dim", "I integrates it into the parent worktree and never commits · X discards it"),
    );
    return lines;
  }
  const workspace = focused === null ? null : focused.workspace;
  if (workspace === null) {
    lines.push(theme.fg("muted", "(select a workspace to see its conversations)"));
    return lines;
  }

  lines.push(theme.bold(workspace.displayName));
  lines.push(
    `status: ${workspace.status} · branch: ${workspace.branch ?? "detached"} · dirty: ${
      workspace.dirty === null ? "unknown" : workspace.dirty ? "yes" : "no"
    }`,
  );
  lines.push(
    `lease: ${workspace.lease ?? "none"} · last activity: ${formatAge(
      now,
      workspace.lastActivityAt,
    )} · sessions: ${workspace.sessionCount}`,
  );
  if (workspace.pendingMove !== null) {
    lines.push(theme.fg("warning", `pending move: ${workspace.pendingMove}`));
  }
  lines.push(`path: ${workspace.path}`);
  lines.push(workspace.odds.length === 0 ? "ODD progress: none bound" : "ODD progress:");
  for (const odd of workspace.odds) {
    const source = odd.source === "historical_snapshot" ? "snapshot" : odd.source;
    lines.push(`  ${odd.path} ${odd.progress} (${source})`);
  }

  const selectedSessionId = workspace.sessions[view.sessionIndex]?.id ?? null;
  lines.push(paneTitle(`Sessions (${workspace.sessions.length})`, view.pane === "sessions", theme));

  const sessionLines =
    workspace.sessions.length === 0
      ? ["(no conversations recorded for this workspace)"]
      : workspace.sessions.map((session) => sessionLine(input, session, selectedSessionId));
  const window = windowLines(
    sessionLines,
    view.pane === "sessions"
      ? scrollOffset(input.offsets.sessions, view.sessionIndex, viewport, sessionLines.length)
      : input.offsets.sessions,
    viewport,
  );
  const block: string[] = [];
  if (window.above > 0) block.push(theme.fg("dim", `(${window.above} more above)`));
  block.push(...window.lines);
  if (window.below > 0) block.push(theme.fg("dim", `(${window.below} more below)`));

  return [...lines, ...block];
}

function sessionLine(
  input: RenderInput,
  session: SessionRow,
  selectedSessionId: string | null,
): string {
  const { view, theme, now } = input;
  const isSelected = view.pane === "sessions" && selectedSessionId === session.id;
  const marker = isSelected ? "> " : "  ";
  const name = session.isCurrent ? `${session.name} · current` : session.name;
  const text = `${marker}${name} · ${formatAge(now, session.lastActivityAt)} · ODD ${session.odd.text}`;
  return isSelected ? theme.fg("accent", text) : theme.fg("text", text);
}

/** The action bar follows focus; a session row never advertises workspace-only actions. */
export function actionBar(view: ManagerViewState, focused: ManagerEntry | null): string[] {
  if (view.pane === "sessions") {
    return [
      "N new conversation · Enter resume · R rename conversation · Tab workspaces · Esc close",
    ];
  }
  if (focused?.kind === "integration") {
    return [
      `${focused.integration.workspaceName} · ${focused.integration.role} · ${focused.integration.status}`,
      "I integrate (never commits) · X discard · F filter · Tab sessions · Esc close",
      "both decisions remove the child worktree once the retained change is settled",
    ];
  }
  const lifecycle = [
    "N new",
    `F filter ${FILTER_LABELS[view.filter]}`,
    `A externals ${view.showExternals ? "on" : "off"}`,
    `S ${
      focused !== null && focused.kind !== "external" && focused.workspace.status === "suspended"
        ? "activate"
        : "suspend"
    }`,
  ].join(" · ");
  const operations = [
    focused?.kind === "recovery" ? "Enter restore" : "Enter move conversation",
    "R rename",
    "D archive",
    "C cleanup",
    "V diagnostics",
    "Tab sessions",
    "Esc close",
  ].join(" · ");
  const hints: string[] = [];
  if (focused?.kind === "external") {
    hints.push("external worktree · adoption required before managed operations");
  }
  if (focused?.kind === "recovery") {
    hints.push("recovery item · Enter restores an archived workspace; nothing is deleted");
  }
  return [lifecycle, operations, ...hints];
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

function footerLines(input: RenderInput, focused: ManagerEntry | null): string[] {
  const { theme, view } = input;
  const lines: string[] = [];
  const prompt = input.prompt;
  if (prompt !== null && prompt !== undefined) {
    lines.push(theme.fg("accent", `${prompt.label}: ${prompt.value}▏`));
    lines.push(theme.fg("dim", "Enter confirm · Esc cancel"));
    return lines;
  }
  const choice = input.choice;
  if (choice !== null && choice !== undefined) {
    const options = choice.options
      .map((option, index) => (index === choice.index ? `> ${option}` : `  ${option}`))
      .join("   ");
    lines.push(theme.fg("accent", `${choice.title}: ${options}`));
    lines.push(theme.fg("dim", "↑/↓ select · Enter continue · Esc cancel"));
    return lines;
  }
  const confirm = input.confirm;
  if (confirm !== null && confirm !== undefined) {
    lines.push(theme.fg("warning", `? ${confirm.message}`));
    lines.push(theme.fg("dim", "y/Enter confirm · n/Esc cancel"));
    return lines;
  }
  for (const bar of actionBar(view, focused)) {
    for (const line of wrapHints(bar, input.width)) lines.push(theme.fg("muted", line));
  }
  const notice = input.notice;
  if (notice !== null && notice !== undefined) {
    lines.push(theme.fg(notice.ok ? "success" : "warning", notice.message));
  }
  return lines;
}
