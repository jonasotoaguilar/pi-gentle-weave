/**
 * The `/skills` panel (skills-panel-redesign T2, S1/S2/S4): a bottom section in
 * Pi's input slot over the available skills of both scopes, with a read-only
 * detail view (header facts plus hooks totals), a separate scrollable hooks
 * view opened with `enter` from the detail, and toggles for the whole skill
 * (`enabled`) and only its hooks (`hooks.enabled`).
 *
 * The frame follows the `/image-generation` picker view: a rounded top rule
 * carrying the title on the left and `esc` on the right, dense body rows
 * between side borders, the focused row on the highlight band with the `▸`
 * glyph, scroll counts when the list overflows the row budget, and the key
 * legend on the last content row above the bottom rule. Every token is painted
 * through the theme roles in `lib/shared/tui-paint.ts` — no colour or escape
 * sequence is named here.
 *
 * The panel is pure-ish: entries, their loader, the theme, the TUI helpers and
 * the render/close callbacks are injected, and the only disk write it can make
 * is `setSkillFlag` on the registry file of the entry's own scope. `available`
 * is automatic: no key here can change it, and the list only ever shows
 * entries where it is `true`. Rendering is paint-last — plain text is measured,
 * clipped and padded first, then painted — and never throws, whatever a
 * malformed entry or a hostile theme does.
 */

// biome-ignore-all lint/suspicious/noControlCharactersInRegex: sanitizes terminal escape and control characters from registry text

import {
  count,
  description,
  emphasize,
  key,
  label,
  legendRow,
  paint,
  title,
  value,
} from "../shared/tui-paint.ts";
import { measure, scrollWindow } from "../shared/view-layout.ts";
import {
  type SkillRegistryEntry,
  type SkillScope,
  setProjectEnabledOverride,
  setProjectHooksOverride,
  setSkillFlag,
} from "./skill-registry.ts";

/**
 * One skill paired with the scope/file of its owning entry, so a toggle writes that file.
 * `entry` is the owning entry (its `available`/hook rules govern); the optional `*Enabled` fields
 * carry the raw global/project booleans composed by `loadScopedSkills` — `null` when that scope
 * holds no boolean for the path — and the effective value with the project override winning.
 * The `*HooksEnabled` fields do the same for `hooks.enabled`: the `o` toggle flips the effective
 * hooks value through the project file only. When absent the panel derives them from
 * `entry`/`scope` alone.
 */
export interface ScopedSkillEntry {
  entry: SkillRegistryEntry;
  scope: SkillScope;
  file: string;
  effectiveEnabled?: boolean;
  globalEnabled?: boolean | null;
  projectEnabled?: boolean | null;
  hasGlobalEntry?: boolean;
  hasProjectEntry?: boolean;
  projectOverride?: boolean;
  effectiveHooksEnabled?: boolean;
  globalHooksEnabled?: boolean | null;
  projectHooksEnabled?: boolean | null;
  projectHooksOverride?: boolean;
  globalFile?: string;
  projectFile?: string;
}

/** The slice of the host TUI helpers the panel measures and matches keys with. */
export interface SkillsTuiHelpers {
  visibleWidth?: (text: string) => number;
  truncateToWidth?: (text: string, width: number, ellipsis?: string) => string;
  wrapTextWithAnsi?: (text: string, width: number) => string[];
  matchesKey?: (data: string, name: string) => boolean;
  isKeyRelease?: (data: string) => boolean;
}

/** The slice of the host theme the paint helpers call. */
export interface SkillsTheme {
  fg?: (role: string, text: string) => string;
  bg?: (role: string, text: string) => string;
  bold?: (text: string) => string;
}

export type SkillFlagName = "enabled" | "hooksEnabled";

export interface SkillsPanelOptions {
  entries?: readonly ScopedSkillEntry[];
  /** Re-read both registries from disk; asked on toggle success and on esc-back. */
  loadEntries?: () => readonly ScopedSkillEntry[];
  theme?: unknown;
  helpers?: SkillsTuiHelpers;
  rowsAvailable?: number | (() => number);
  requestRender?: () => void;
  onClose?: () => void;
  setFlag?: (file: string, skillPath: string, flag: SkillFlagName, value: boolean) => boolean;
  setProjectEnabledOverride?: (
    projectFile: string,
    skillPath: string,
    name: string,
    value: boolean | null,
  ) => boolean;
  setProjectHooksOverride?: (
    projectFile: string,
    skillPath: string,
    name: string,
    value: boolean | null,
  ) => boolean;
}

export interface SkillsPanelComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
  dispose(): void;
}

const TITLE = "Skills";
const EMPTY_TEXT = "No available skills.";
const FRAME_ROLE = "border";
const FRAME_SIDE = "│";
// The shortest frame worth drawing, matching the picker view's minimum width.
const MIN_WIDTH = 24;
// Per-view total-row caps: the list spends 7 chrome rows (top rule,
// two header rows, one blank row, one blank row above the legend, legend,
// bottom rule) so a 13-row cap leaves room for 5 skill rows plus the
// `↓ n more` hint; the detail and hooks views may use up to 16 rows so their
// content stays legible.
const LIST_MAX_ROWS = 13;
const DETAIL_MAX_ROWS = 16;
const HOOKS_MAX_ROWS = 16;
const DEFAULT_ROWS = 10;
// List chrome: top rule, two header rows, one blank row, one blank row above the
// legend, legend row, bottom rule.
const LIST_CHROME_ROWS = 7;
// Detail/hooks chrome: top rule, one blank row above the legend, legend row, bottom rule.
const DETAIL_CHROME_ROWS = 4;
const HOOKS_CHROME_ROWS = 4;
const MIN_PANEL_ROWS = 5;
// Fixed tool order for the read-only hook listing.
const TOOLS = ["bash", "read", "write", "edit"] as const;

const LIST_FOOTER = Object.freeze([
  { key: "↑↓", text: "↑↓ navigate", short: "↑↓ navigate", priority: 100 },
  { key: "enter", text: "enter open", short: "enter", priority: 80 },
  { key: "esc", text: "esc close", short: "esc", priority: 60 },
]);
const DETAIL_FOOTER = Object.freeze([
  { key: "enter", text: "enter hooks", short: "enter hooks", priority: 105 },
  { key: "g", text: "g toggle global", short: "g global", priority: 100 },
  { key: "p", text: "p toggle project", short: "p project", priority: 95 },
  { key: "h", text: "h toggle hooks", short: "h hooks", priority: 90 },
  { key: "o", text: "o toggle project hooks", short: "o project hooks", priority: 85 },
  { key: "esc", text: "esc back", short: "esc", priority: 80 },
]);
const HOOKS_FOOTER = Object.freeze([
  { key: "↑↓", text: "↑↓ scroll", short: "↑↓ scroll", priority: 90 },
  { key: "esc", text: "esc back", short: "esc back", priority: 80 },
]);
const HOOKS_FOOTER_PLAIN = Object.freeze([
  { key: "esc", text: "esc back", short: "esc back", priority: 80 },
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isUsableEntry(value: unknown): value is ScopedSkillEntry {
  try {
    if (!isPlainObject(value)) return false;
    if (value.scope !== "global" && value.scope !== "project") return false;
    if (typeof value.file !== "string" || value.file === "") return false;
    if (!isPlainObject(value.entry)) return false;
    return textOf(value.entry.name) !== "" && textOf(value.entry.path) !== "";
  } catch {
    return false;
  }
}

/** The usable entries in deterministic order: by name, then scope, then path. Never throws. */
export function sortScopedSkills(
  entries: readonly ScopedSkillEntry[] | null | undefined,
): ScopedSkillEntry[] {
  try {
    const list = (Array.isArray(entries) ? entries : []).filter(isUsableEntry);
    return list.slice().sort((a, b) => {
      const byName = compareText(textOf(a.entry.name), textOf(b.entry.name));
      if (byName !== 0) return byName;
      const byScope = compareText(a.scope, b.scope);
      if (byScope !== 0) return byScope;
      return compareText(textOf(a.entry.path), textOf(b.entry.path));
    });
  } catch {
    return [];
  }
}

/** Only the entries Pi currently loads (`available === true`), in list order. */
export function availableScopedSkills(
  entries: readonly ScopedSkillEntry[] | null | undefined,
): ScopedSkillEntry[] {
  return sortScopedSkills(entries).filter((scoped) => scoped.entry.available === true);
}

interface SafeHooks {
  enabled: boolean;
  prompt: string[];
  pretool: Partial<Record<(typeof TOOLS)[number], string[]>>;
  posttool: Partial<Record<(typeof TOOLS)[number], string[]>>;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function safeHooks(entry: SkillRegistryEntry): SafeHooks {
  const raw: Record<string, unknown> = isPlainObject(entry.hooks) ? entry.hooks : {};
  const phase = (value: unknown): SafeHooks["pretool"] => {
    const out: SafeHooks["pretool"] = {};
    const source: Record<string, unknown> = isPlainObject(value) ? value : {};
    for (const tool of TOOLS) out[tool] = stringList(source[tool]);
    return out;
  };
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    prompt: stringList(raw.prompt),
    pretool: phase(raw.pretool),
    posttool: phase(raw.posttool),
  };
}

// The wrap-once guard the files views use: a missing, partial or hostile theme
// leaves the text plain instead of breaking a render.
function guardedTheme(theme: unknown): Required<SkillsTheme> {
  const source: Record<string, unknown> = isPlainObject(theme) ? theme : {};
  const call = (name: string, role: string | undefined, text: string): string => {
    try {
      const fn = source[name];
      if (typeof fn === "function") {
        // Call with the theme as receiver: the host Theme class implements
        // fg/bg/bold using `this`, so a detached call would throw.
        const painted =
          name === "bold"
            ? (fn as (this: unknown, value: string) => unknown).call(source, text)
            : (fn as (this: unknown, role: string, value: string) => unknown).call(
                source,
                role ?? "",
                text,
              );
        if (typeof painted === "string") return painted;
      }
    } catch {
      // Fall through to the plain text.
    }
    return String(text);
  };
  return {
    fg: (role, text) => call("fg", role, text),
    bg: (role, text) => call("bg", role, text),
    bold: (text) => call("bold", undefined, text),
  };
}

// No escape sequence or control character from a name, path or hook rule reaches
// a painted row, so registry text can never move the cursor or break the frame.
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function sanitize(value: unknown): string {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  return text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(CONTROL_CHARS, " ");
}

function rawKeyName(data: string): string {
  switch (data) {
    case "\u001b[A":
    case "\u001bOA":
      return "up";
    case "\u001b[B":
    case "\u001bOB":
      return "down";
    case "\u001b":
      return "escape";
    case "\r":
      return "enter";
    case "\n":
      return "ctrl+j";
    case "\u000b":
      return "ctrl+k";
    case "\u0003":
      return "ctrl+c";
    default:
      return data;
  }
}

function onOff(value: boolean): string {
  return value ? "on" : "off";
}

function onOffOrDefault(value: boolean | null): string {
  return value === null ? "default" : onOff(value);
}

/** The effective enabled for this cwd: composed value when present, else the owning entry. */
function effectiveEnabledOf(scoped: ScopedSkillEntry): boolean {
  return typeof scoped.effectiveEnabled === "boolean"
    ? scoped.effectiveEnabled
    : scoped.entry.enabled !== false;
}

/** The raw global `enabled` boolean, or null when the global registry holds none for the path. */
function globalEnabledOf(scoped: ScopedSkillEntry): boolean | null {
  if (typeof scoped.globalEnabled === "boolean") return scoped.globalEnabled;
  if (scoped.globalEnabled === null) return null;
  return scoped.scope === "global" ? scoped.entry.enabled !== false : null;
}

/** The raw project `enabled` boolean, or null when the project registry holds none for the path. */
function projectEnabledOf(scoped: ScopedSkillEntry): boolean | null {
  if (typeof scoped.projectEnabled === "boolean") return scoped.projectEnabled;
  if (scoped.projectEnabled === null) return null;
  return scoped.scope === "project" ? scoped.entry.enabled !== false : null;
}

function hasGlobalEntryOf(scoped: ScopedSkillEntry): boolean {
  return typeof scoped.hasGlobalEntry === "boolean"
    ? scoped.hasGlobalEntry
    : scoped.scope === "global";
}

/** Whether a project override (a project boolean for a globally owned skill) governs this skill. */
function hasProjectOverrideOf(scoped: ScopedSkillEntry): boolean {
  if (typeof scoped.projectOverride === "boolean") return scoped.projectOverride;
  return scoped.scope === "global" && projectEnabledOf(scoped) !== null;
}

/** The raw global `hooks.enabled` boolean, or null when the global registry holds none for the path. */
function globalHooksEnabledOf(scoped: ScopedSkillEntry): boolean | null {
  if (typeof scoped.globalHooksEnabled === "boolean") return scoped.globalHooksEnabled;
  if (scoped.globalHooksEnabled === null) return null;
  return scoped.scope === "global" ? safeHooks(scoped.entry).enabled : null;
}

/** The raw project `hooks.enabled` boolean, or null when the project registry holds none for the path. */
function projectHooksEnabledOf(scoped: ScopedSkillEntry): boolean | null {
  if (typeof scoped.projectHooksEnabled === "boolean") return scoped.projectHooksEnabled;
  if (scoped.projectHooksEnabled === null) return null;
  return scoped.scope === "project" ? safeHooks(scoped.entry).enabled : null;
}

/** The effective hooks state for this cwd: composed value when present, else project ?? global ?? owning entry. */
function effectiveHooksEnabledOf(scoped: ScopedSkillEntry): boolean {
  if (typeof scoped.effectiveHooksEnabled === "boolean") return scoped.effectiveHooksEnabled;
  return (
    projectHooksEnabledOf(scoped) ?? globalHooksEnabledOf(scoped) ?? safeHooks(scoped.entry).enabled
  );
}

/** Whether a project hooks override (a project hooks boolean for a globally owned skill) governs this skill. */
function hasProjectHooksOverrideOf(scoped: ScopedSkillEntry): boolean {
  if (typeof scoped.projectHooksOverride === "boolean") return scoped.projectHooksOverride;
  return scoped.scope === "global" && projectHooksEnabledOf(scoped) !== null;
}

function statusTextOf(scoped: ScopedSkillEntry, hooksEnabled: boolean): string {
  const globalValue = globalEnabledOf(scoped);
  const projectValue = projectEnabledOf(scoped);
  let scopePart: string;
  if (scoped.scope === "global" && projectValue !== null) {
    scopePart = `project override; global: ${onOffOrDefault(globalValue)}`;
  } else if (scoped.scope === "project") {
    scopePart = `project: ${onOffOrDefault(projectValue)} · global: ${onOffOrDefault(globalValue)}`;
  } else {
    scopePart = `global: ${onOffOrDefault(globalValue)} · project: ${onOffOrDefault(projectValue)}`;
  }
  return `enabled: ${onOff(effectiveEnabledOf(scoped))} (${scopePart}) · hooks ${onOff(hooksEnabled)}`;
}

/** One plain-text stretch of a body row and the theme role that paints it. */
type RowRole =
  | "title"
  | "value"
  | "label"
  | "count"
  | "muted"
  | "error"
  | "warning"
  | "success"
  | "accent"
  | "key"
  | "badgeGlobal"
  | "badgeProject"
  | "override";

interface RowSegment {
  text: string;
  role: RowRole;
}

/** Mount the `/skills` panel. See the module header for the contract it keeps. */
export function createSkillsPanel(options: SkillsPanelOptions = {}): SkillsPanelComponent {
  const opts: SkillsPanelOptions = options !== null && typeof options === "object" ? options : {};
  const theme = guardedTheme(opts.theme);
  const helpers: SkillsTuiHelpers =
    opts.helpers !== null && typeof opts.helpers === "object" ? opts.helpers : {};
  const rowsAvailable = opts.rowsAvailable;
  const onClose = typeof opts.onClose === "function" ? opts.onClose : null;
  const requestRender = typeof opts.requestRender === "function" ? opts.requestRender : null;
  const loadEntries = typeof opts.loadEntries === "function" ? opts.loadEntries : null;
  const toggleFlag =
    typeof opts.setFlag === "function"
      ? opts.setFlag
      : (file: string, skillPath: string, flag: SkillFlagName, flagValue: boolean) =>
          setSkillFlag(file, skillPath, flag, flagValue);
  const toggleProjectOverride =
    typeof opts.setProjectEnabledOverride === "function"
      ? opts.setProjectEnabledOverride
      : (file: string, skillPath: string, name: string, value: boolean | null) =>
          setProjectEnabledOverride(file, skillPath, name, value);
  const toggleProjectHooksOverride =
    typeof opts.setProjectHooksOverride === "function"
      ? opts.setProjectHooksOverride
      : (file: string, skillPath: string, name: string, value: boolean | null) =>
          setProjectHooksOverride(file, skillPath, name, value);

  let entries = availableScopedSkills(opts.entries);
  let selected = 0;
  let view: "list" | "detail" | "hooks" = "list";
  let detail: ScopedSkillEntry | null = null;
  let hooksOffset = 0;
  let lastHooksRows = 0;
  let status: { text: string; kind: "info" | "error" } | null = null;
  let completed = false;
  let disposed = false;

  // Plain-text truncation through the injected helpers, falling back to a
  // codepoint slice: measuring and clipping always agree before anything paints.
  const metrics = {
    truncateToWidth(text: string, width: number, ellipsis?: string) {
      try {
        if (typeof helpers.truncateToWidth === "function") {
          const cut = helpers.truncateToWidth(text, width, ellipsis);
          if (typeof cut === "string") return cut;
        }
      } catch {
        // Fall through to the plain codepoint slice.
      }
      const chars = [...String(text)];
      return chars.length > width
        ? `${chars.slice(0, Math.max(0, width - 1)).join("")}${ellipsis === undefined ? "" : ellipsis}`
        : String(text);
    },
  };

  function repaint(): void {
    try {
      requestRender?.();
    } catch {
      // A hostile host callback never breaks the panel.
    }
  }

  function clampedSelected(): number {
    if (entries.length === 0) return 0;
    return Math.max(0, Math.min(entries.length - 1, selected));
  }

  function focused(): ScopedSkillEntry | null {
    return entries[clampedSelected()] ?? null;
  }

  function sameSkill(a: ScopedSkillEntry, b: ScopedSkillEntry): boolean {
    return a.file === b.file && textOf(a.entry.path) === textOf(b.entry.path);
  }

  function reloadEntries(): void {
    if (loadEntries === null) return;
    let fresh: unknown;
    try {
      fresh = loadEntries();
    } catch {
      return;
    }
    if (!Array.isArray(fresh)) return;
    entries = availableScopedSkills(fresh as ScopedSkillEntry[]);
    selected = clampedSelected();
    if (detail !== null) {
      detail =
        entries.find((candidate) => sameSkill(candidate, detail as ScopedSkillEntry)) ?? detail;
    }
  }

  function availableRowsValue(cap: number): number {
    let available: unknown = rowsAvailable;
    if (typeof available === "function") {
      try {
        available = available();
      } catch {
        return DEFAULT_ROWS;
      }
    }
    const value = Number(available);
    if (!Number.isFinite(value) || value <= 0) return DEFAULT_ROWS;
    return Math.max(0, Math.min(cap, Math.floor(value)));
  }

  function clipPlain(text: string, room: number): string {
    const value = sanitize(text);
    if (room <= 0) return "";
    if (measure(helpers, value) <= room) return value;
    return metrics.truncateToWidth(value, room, "…");
  }

  function padPlain(text: string, width: number): string {
    return text + " ".repeat(Math.max(0, width - measure(helpers, text)));
  }

  // The picker-view frame: `╭─ <title> ─── esc ─╮` on top, side borders on every
  // body row, and a plain `╰───╯` rule at the bottom.
  function frameTop(width: number, titleText: string): string {
    const shown = clipPlain(titleText, Math.max(1, width - 11));
    const left = `${paint(theme, FRAME_ROLE, "╭─")} ${title(theme, shown)} `;
    const right = ` ${key(theme, "esc")} ${paint(theme, FRAME_ROLE, "─╮")}`;
    const fill = Math.max(0, width - measure(helpers, left) - measure(helpers, right));
    return `${left}${paint(theme, FRAME_ROLE, "─".repeat(fill))}${right}`;
  }

  function frameBottom(width: number): string {
    return paint(theme, FRAME_ROLE, `╰${"─".repeat(Math.max(0, width - 2))}╯`);
  }

  function frameRow(paintedContent: string): string {
    const side = paint(theme, FRAME_ROLE, FRAME_SIDE);
    return `${side} ${paintedContent} ${side}`;
  }

  function bgBand(paintedContent: string): string {
    try {
      return String(theme.bg("selectedBg", paintedContent));
    } catch {
      return paintedContent;
    }
  }

  // Clip plain segments to the inner width first (paint-last): the segment that
  // crosses the edge loses its tail to the ellipsis, later segments drop.
  function clipSegments(segments: readonly RowSegment[], inner: number): RowSegment[] {
    const kept: RowSegment[] = [];
    let room = Math.max(0, inner);
    for (const segment of segments) {
      if (room <= 0) break;
      const text = sanitize(segment.text);
      if (text === "") continue;
      const size = measure(helpers, text);
      if (size <= room) {
        kept.push({ text, role: segment.role });
        room -= size;
      } else {
        kept.push({ text: metrics.truncateToWidth(text, room, "…"), role: segment.role });
        room = 0;
      }
    }
    return kept;
  }

  function paintSegment(segment: RowSegment): string {
    switch (segment.role) {
      case "title":
        return title(theme, segment.text);
      case "label":
        return label(theme, segment.text);
      case "muted":
        return description(theme, segment.text);
      case "count":
        return count(theme, segment.text);
      case "error":
        return paint(theme, "error", segment.text);
      case "warning":
        return paint(theme, "warning", segment.text);
      case "success":
        return paint(theme, "customMessageLabel", segment.text);
      case "accent":
        return emphasize(theme, paint(theme, "accent", segment.text));
      case "key":
        return key(theme, segment.text);
      case "badgeGlobal":
        return description(theme, segment.text);
      case "badgeProject":
        return emphasize(theme, paint(theme, "customMessageLabel", segment.text));
      case "override":
        return emphasize(theme, paint(theme, "mdHeading", segment.text));
      default:
        return value(theme, segment.text);
    }
  }

  // One framed body row: plain text measured, clipped and padded to the inner
  // width, then painted — a focused row keeps its token colours inside the
  // selected-background band.
  function composedRow(
    segments: readonly RowSegment[],
    inner: number,
    isFocused = false,
    kind: "body" | "header" = "body",
  ): string {
    const kept = clipSegments(segments, inner);
    const used = kept.reduce((total, segment) => total + measure(helpers, segment.text), 0);
    const pad = " ".repeat(Math.max(0, inner - used));
    if (kind === "header") return frameRow(`${kept.map(paintSegment).join("")}${pad}`);
    const painted = `${kept.map(paintSegment).join("")}${pad}`;
    if (isFocused) return frameRow(bgBand(painted));
    return frameRow(painted);
  }

  function blankRow(inner: number): string {
    return frameRow(" ".repeat(Math.max(0, inner)));
  }

  function compactPath(text: string): string {
    return text.replace(/^\/home\/[^/]+\//, "~/");
  }

  function scopeBadge(scoped: ScopedSkillEntry): string {
    return `[${scoped.scope}]`;
  }

  function badgeRole(scoped: ScopedSkillEntry): RowSegment["role"] {
    return scoped.scope === "project" ? "badgeProject" : "badgeGlobal";
  }

  function onOffRole(value: boolean): RowSegment["role"] {
    return value ? "value" : "warning";
  }

  function totalsOf(available: readonly ScopedSkillEntry[]) {
    let enabled = 0;
    let hooksOff = 0;
    let globalCount = 0;
    let projectCount = 0;
    for (const scoped of available) {
      if (effectiveEnabledOf(scoped)) enabled += 1;
      if (!effectiveHooksEnabledOf(scoped)) hooksOff += 1;
      if (scoped.scope === "project") projectCount += 1;
      else globalCount += 1;
    }
    return {
      total: available.length,
      enabled,
      disabled: available.length - enabled,
      hooksOff,
      globalCount,
      projectCount,
    };
  }

  function statHeaderRows(inner: number, available: readonly ScopedSkillEntry[]): string[] {
    const totals = totalsOf(available);
    const row1: RowSegment[] = [
      { text: "total: ", role: "label" },
      { text: `${totals.total} skills`, role: "value" },
      { text: " · enabled: ", role: "label" },
      { text: String(totals.enabled), role: "value" },
      { text: " · disabled: ", role: "label" },
      { text: String(totals.disabled), role: totals.disabled > 0 ? "warning" : "value" },
      { text: " · hooks off: ", role: "label" },
      { text: String(totals.hooksOff), role: totals.hooksOff > 0 ? "warning" : "value" },
    ];
    const row2: RowSegment[] = [
      { text: "scopes: ", role: "label" },
      { text: "[global]", role: "badgeGlobal" },
      { text: ` ${totals.globalCount}`, role: "value" },
      { text: " · ", role: "muted" },
      { text: "[project]", role: "badgeProject" },
      { text: ` ${totals.projectCount}`, role: "value" },
    ];
    return [composedRow(row1, inner, false, "header"), composedRow(row2, inner, false, "header")];
  }

  function listRow(scoped: ScopedSkillEntry, isFocused: boolean, inner: number): string {
    const entry = scoped.entry;
    const chips: RowSegment[] = [];
    if (!effectiveEnabledOf(scoped)) chips.push({ text: "disabled", role: "warning" });
    if (hasProjectOverrideOf(scoped)) chips.push({ text: "override", role: "override" });
    if (!effectiveHooksEnabledOf(scoped)) chips.push({ text: "hooks off", role: "warning" });
    const badge = ` ${scopeBadge(scoped)}`;
    const badgeWidth = 9;
    const chipBudget = 30;
    const nameWidth = Math.min(34, Math.max(8, inner - 2 - 2 - badgeWidth - 1 - chipBudget));
    const name = clipPlain(textOf(entry.name), nameWidth);
    const namePad = " ".repeat(Math.max(0, nameWidth - measure(helpers, name)));
    const segments: RowSegment[] = [
      { text: isFocused ? "▸ " : "  ", role: "key" },
      { text: name, role: "value" },
      { text: `${namePad}  `, role: "value" },
      { text: badge, role: badgeRole(scoped) },
      { text: " ".repeat(Math.max(0, badgeWidth - measure(helpers, badge))), role: "value" },
      { text: " ", role: "value" },
    ];
    chips.forEach((chip, index) => {
      if (index > 0) segments.push({ text: " · ", role: "muted" });
      segments.push(chip);
    });
    return composedRow(segments, inner, isFocused);
  }

  function listBody(
    inner: number,
    bodyBudget: number,
    available: readonly ScopedSkillEntry[],
  ): string[] {
    if (available.length === 0) {
      return [composedRow([{ text: EMPTY_TEXT, role: "muted" }], inner)];
    }
    const focusedIndex = clampedSelected();
    const costs = available.map(() => 1);
    const reserveHints = bodyBudget >= 3;
    let visible = Math.min(available.length, Math.max(1, bodyBudget));
    let window = scrollWindow(costs, { budget: visible, index: focusedIndex });
    for (let step = 0; step < 4; step += 1) {
      const hints =
        reserveHints && bodyBudget >= 3
          ? (window.start > 0 ? 1 : 0) + (window.end < available.length ? 1 : 0)
          : 0;
      const next = Math.max(1, Math.min(available.length, bodyBudget - hints));
      if (next === visible) break;
      visible = next;
      window = scrollWindow(costs, { budget: visible, index: focusedIndex });
    }
    const rows: string[] = [];
    if (reserveHints && window.start > 0 && rows.length < bodyBudget) {
      rows.push(composedRow([{ text: `↑ ${window.start} more`, role: "muted" }], inner));
    }
    for (let index = window.start; index < window.end && rows.length < bodyBudget; index += 1) {
      const scoped = available[index] as ScopedSkillEntry;
      rows.push(listRow(scoped, index === focusedIndex, inner));
    }
    if (reserveHints && window.end < available.length && rows.length < bodyBudget) {
      rows.push(
        composedRow([{ text: `↓ ${available.length - window.end} more`, role: "muted" }], inner),
      );
    }
    return rows;
  }

  function detailHeaderRows(scoped: ScopedSkillEntry, inner: number): string[] {
    const entry = scoped.entry;
    const effectiveHooks = effectiveHooksEnabledOf(scoped);
    const effective = effectiveEnabledOf(scoped);
    const globalValue = globalEnabledOf(scoped);
    const projectValue = projectEnabledOf(scoped);
    const globalHooksValue = globalHooksEnabledOf(scoped);
    const projectHooksValue = projectHooksEnabledOf(scoped);
    const stateWord = (value: boolean | null): string =>
      value === null ? "default" : value ? "on" : "off";
    const stateRole = (value: boolean | null): RowSegment["role"] =>
      value === null ? "muted" : value ? "value" : "warning";
    const row1: RowSegment[] = [
      { text: "scope: ", role: "label" },
      { text: scopeBadge(scoped), role: badgeRole(scoped) },
      { text: "  status: ", role: "label" },
      { text: effective ? "enabled" : "disabled", role: onOffRole(effective) },
      { text: " · hooks ", role: "label" },
      { text: effectiveHooks ? "on" : "off", role: onOffRole(effectiveHooks) },
    ];
    const row2: RowSegment[] = [
      { text: "global: ", role: "label" },
      { text: stateWord(globalValue), role: stateRole(globalValue) },
      { text: " · project: ", role: "label" },
      { text: stateWord(projectValue), role: stateRole(projectValue) },
      { text: " · override: ", role: "label" },
      {
        text: hasProjectOverrideOf(scoped) ? "project" : "none",
        role: hasProjectOverrideOf(scoped) ? "override" : "muted",
      },
    ];
    const hooksRow: RowSegment[] = [
      { text: "hooks global: ", role: "label" },
      { text: stateWord(globalHooksValue), role: stateRole(globalHooksValue) },
      { text: " · hooks project: ", role: "label" },
      { text: stateWord(projectHooksValue), role: stateRole(projectHooksValue) },
      { text: " · hooks override: ", role: "label" },
      {
        text: hasProjectHooksOverrideOf(scoped) ? "project" : "none",
        role: hasProjectHooksOverrideOf(scoped) ? "override" : "muted",
      },
    ];
    const pathSegments: RowSegment[] = [
      { text: "available: ", role: "label" },
      { text: entry.available === true ? "yes" : "no", role: "value" },
      { text: " (automatic)  ", role: "muted" },
      { text: "path: ", role: "label" },
      { text: compactPath(textOf(entry.path)), role: "value" },
    ];
    return [
      composedRow(row1, inner, false, "header"),
      composedRow(row2, inner, false, "header"),
      composedRow(hooksRow, inner, false, "header"),
      composedRow(pathSegments, inner, false, "header"),
    ];
  }

  function hooksTotalsOf(scoped: ScopedSkillEntry) {
    const hooks = safeHooks(scoped.entry);
    const phaseTotal = (phase: "pretool" | "posttool") =>
      TOOLS.reduce((sum, tool) => sum + (hooks[phase][tool]?.length ?? 0), 0);
    return {
      prompt: hooks.prompt.length,
      pretool: phaseTotal("pretool"),
      posttool: phaseTotal("posttool"),
    };
  }

  // The detail body: the three header fact rows, a blank row, then the `hooks`
  // subsection with aligned totals only — never the rules themselves.
  function detailBody(inner: number, bodyBudget: number, scoped: ScopedSkillEntry): string[] {
    const totals = hooksTotalsOf(scoped);
    const segmentRows: RowSegment[][] = [
      [],
      [{ text: "hooks", role: "title" }],
      [
        { text: `  ${"prompt".padEnd(10)}`, role: "label" },
        { text: String(totals.prompt), role: "value" },
      ],
      [
        { text: `  ${"pretool".padEnd(10)}`, role: "label" },
        { text: String(totals.pretool), role: "value" },
      ],
      [
        { text: `  ${"posttool".padEnd(10)}`, role: "label" },
        { text: String(totals.posttool), role: "value" },
      ],
    ];
    const rows = [
      ...detailHeaderRows(scoped, inner),
      ...segmentRows.map((segments) => composedRow(segments, inner)),
    ];
    return rows.slice(0, Math.max(0, bodyBudget));
  }

  // The hooks view body rows: phase groups with a blank separator between
  // them, empty phases/tools omitted, one `no hooks configured` row when empty.
  function hooksViewRows(scoped: ScopedSkillEntry): RowSegment[][] {
    const hooks = safeHooks(scoped.entry);
    const rows: RowSegment[][] = [];
    const group = (heading: RowSegment[]) => {
      if (rows.length > 0) rows.push([]);
      rows.push(heading);
    };
    if (hooks.prompt.length > 0) {
      group([
        { text: "prompt", role: "title" },
        { text: `  ${hooks.prompt.length}`, role: "muted" },
      ]);
      for (const rule of hooks.prompt) {
        rows.push([
          { text: "  • ", role: "accent" },
          { text: rule, role: "value" },
        ]);
      }
    }
    for (const phase of ["pretool", "posttool"] as const) {
      const activeTools = TOOLS.filter((tool) => (hooks[phase][tool]?.length ?? 0) > 0);
      if (activeTools.length === 0) continue;
      const count = activeTools.reduce((sum, tool) => sum + (hooks[phase][tool]?.length ?? 0), 0);
      group([
        { text: phase, role: "title" },
        { text: `  ${count}`, role: "muted" },
      ]);
      for (const tool of activeTools) {
        for (const rule of hooks[phase][tool] ?? []) {
          rows.push([
            { text: "  ", role: "value" },
            { text: tool.padEnd(8), role: "label" },
            { text: "• ", role: "accent" },
            { text: rule, role: "value" },
          ]);
        }
      }
    }
    if (rows.length === 0) return [[{ text: "no hooks configured", role: "muted" }]];
    return rows;
  }

  function hooksBody(
    inner: number,
    bodyBudget: number,
    scoped: ScopedSkillEntry,
  ): { rows: string[]; scrollable: boolean } {
    lastHooksRows = 0;
    const hooks = hooksViewRows(scoped);
    const reserveHints = bodyBudget >= 3;
    let visible = Math.min(hooks.length, Math.max(1, bodyBudget));
    let offset = Math.max(0, Math.min(hooksOffset, Math.max(0, hooks.length - visible)));
    for (let step = 0; step < 4; step += 1) {
      const hints =
        reserveHints && bodyBudget >= 3
          ? (offset > 0 ? 1 : 0) + (offset + visible < hooks.length ? 1 : 0)
          : 0;
      const next = Math.max(1, Math.min(hooks.length, bodyBudget - hints));
      if (next === visible) break;
      visible = next;
      offset = Math.max(0, Math.min(hooksOffset, Math.max(0, hooks.length - visible)));
    }
    hooksOffset = offset;
    lastHooksRows = visible;
    const rows: string[] = [];
    if (reserveHints && offset > 0) {
      rows.push(composedRow([{ text: `↑ ${offset} more`, role: "muted" }], inner));
    }
    for (const segments of hooks.slice(offset, offset + visible)) {
      rows.push(composedRow(segments, inner));
    }
    if (reserveHints && offset + visible < hooks.length) {
      rows.push(
        composedRow(
          [{ text: `↓ ${hooks.length - (offset + visible)} more`, role: "muted" }],
          inner,
        ),
      );
    }
    return { rows, scrollable: hooks.length > bodyBudget };
  }

  function legendFrame(
    inner: number,
    entriesFooter: readonly {
      key: string;
      text: string;
      short: string;
      priority: number;
    }[],
  ): string {
    const legend = legendRow(theme, entriesFooter, inner, (text: string) => measure(helpers, text));
    const padding = Math.max(0, inner - measure(helpers, legend));
    return frameRow(`${legend}${" ".repeat(padding)}`);
  }

  function renderInner(width: number): string[] {
    const w = Number.isFinite(Number(width)) ? Math.floor(Number(width)) : 0;
    if (w <= 0) return [];
    const cap =
      view === "list" ? LIST_MAX_ROWS : view === "detail" ? DETAIL_MAX_ROWS : HOOKS_MAX_ROWS;
    const available = availableRowsValue(cap);
    if (w < MIN_WIDTH || available < MIN_PANEL_ROWS) {
      return [padPlain(clipPlain(`${TITLE} — enlarge the terminal`, w), w)];
    }
    const inner = Math.max(1, w - 4);
    const statusRow =
      status === null
        ? []
        : [
            composedRow(
              [
                {
                  text: `${status.kind === "error" ? "✗" : "✓"} ${sanitize(status.text)}`,
                  role: status.kind === "error" ? "error" : "success",
                },
              ],
              inner,
            ),
          ];
    if (view === "hooks") {
      const current = detail ?? focused();
      if (current === null) return [];
      const bodyBudget = Math.max(1, available - HOOKS_CHROME_ROWS);
      const result = hooksBody(inner, bodyBudget, current);
      const footer = result.scrollable ? HOOKS_FOOTER : HOOKS_FOOTER_PLAIN;
      const titleText = `${TITLE} · ${sanitize(textOf(current.entry.name))} · hooks`;
      return [
        frameTop(w, titleText),
        ...result.rows,
        blankRow(inner),
        legendFrame(inner, footer),
        frameBottom(w),
      ];
    }
    if (view === "detail") {
      const current = detail ?? focused();
      if (current === null) return [];
      const bodyBudget = Math.max(1, available - DETAIL_CHROME_ROWS - statusRow.length);
      const rows = detailBody(inner, bodyBudget, current);
      const titleText = `${TITLE} · ${sanitize(textOf(current.entry.name))}`;
      return [
        frameTop(w, titleText),
        ...rows,
        ...statusRow,
        blankRow(inner),
        legendFrame(inner, DETAIL_FOOTER),
        frameBottom(w),
      ];
    }
    const bodyBudget = Math.max(1, available - LIST_CHROME_ROWS - statusRow.length);
    const body = listBody(inner, bodyBudget, entries);
    return [
      frameTop(w, TITLE),
      ...statHeaderRows(inner, entries),
      blankRow(inner),
      ...body,
      ...statusRow,
      blankRow(inner),
      legendFrame(inner, LIST_FOOTER),
      frameBottom(w),
    ];
  }

  function render(width: number): string[] {
    try {
      return renderInner(width);
    } catch {
      return [];
    }
  }

  function keyMatches(data: string, names: readonly string[]): boolean {
    for (const name of names) {
      try {
        if (typeof helpers.matchesKey === "function" && helpers.matchesKey(data, name)) return true;
      } catch {
        // A throwing matcher never matches; the string fallback decides below.
      }
    }
    const raw = rawKeyName(data);
    return names.some((name) => data === name || raw === name);
  }

  function isRelease(data: string): boolean {
    try {
      return typeof helpers.isKeyRelease === "function" && helpers.isKeyRelease(data) === true;
    } catch {
      return false;
    }
  }

  function repaintAfter(change: boolean): void {
    if (change) repaint();
  }

  function moveSelection(delta: number): boolean {
    if (entries.length === 0) return false;
    const next = Math.max(0, Math.min(entries.length - 1, clampedSelected() + delta));
    if (next === clampedSelected()) return false;
    selected = next;
    return true;
  }

  function scrollHooks(delta: number): boolean {
    const current = detail ?? focused();
    if (current === null || lastHooksRows <= 0) return false;
    const total = hooksViewRows(current).length;
    const maxStart = Math.max(0, total - lastHooksRows);
    const next = Math.max(0, Math.min(maxStart, hooksOffset + delta));
    if (next === hooksOffset) return false;
    hooksOffset = next;
    return true;
  }

  function close(): void {
    if (completed || disposed) return;
    completed = true;
    repaint();
    try {
      onClose?.();
    } catch {
      // A settled panel is not a failed panel.
    }
  }

  function openDetail(): void {
    const scoped = focused();
    if (scoped === null) return;
    detail = scoped;
    view = "detail";
    hooksOffset = 0;
    status = null;
    repaint();
  }

  function openHooks(): void {
    if (detail === null) detail = focused();
    if (detail === null) return;
    view = "hooks";
    hooksOffset = 0;
    repaint();
  }

  function backToDetail(): void {
    view = "detail";
    repaint();
  }

  function backToList(): void {
    view = "list";
    detail = null;
    status = null;
    reloadEntries();
    repaint();
  }

  function failToggle(file: string, what: string): void {
    const base = sanitize(file).split(/[\\/]/).pop() ?? "registry";
    status = { text: `could not update ${base}; ${what} unchanged`, kind: "error" };
    repaint();
  }

  // After a successful write: reload from disk when a loader exists and keep the detail on the
  // reloaded skill; otherwise fall back to the locally updated copy.
  function finishToggle(current: ScopedSkillEntry, fallback: ScopedSkillEntry, text: string): void {
    reloadEntries();
    const found =
      loadEntries !== null ? entries.find((candidate) => sameSkill(candidate, current)) : undefined;
    if (found !== undefined) {
      detail = found;
      const at = entries.findIndex((candidate) => sameSkill(candidate, current));
      if (at >= 0) selected = at;
    } else {
      detail = fallback;
    }
    status = { text, kind: "info" };
    repaint();
  }

  function toggle(flag: SkillFlagName): void {
    const current = detail;
    if (current === null || completed || disposed) return;
    const hooks = safeHooks(current.entry);
    const next = flag === "enabled" ? current.entry.enabled === false : !hooks.enabled;
    let ok = false;
    try {
      ok = toggleFlag(current.file, textOf(current.entry.path), flag, next) === true;
    } catch {
      ok = false;
    }
    if (!ok) {
      failToggle(current.file, flag === "enabled" ? "enabled" : "hooks.enabled");
      return;
    }
    const fallback: ScopedSkillEntry = {
      ...current,
      entry:
        flag === "enabled"
          ? { ...current.entry, enabled: next }
          : { ...current.entry, hooks: { ...current.entry.hooks, enabled: next } },
      ...(flag === "enabled"
        ? current.scope === "global"
          ? { globalEnabled: next, effectiveEnabled: projectEnabledOf(current) ?? next }
          : { projectEnabled: next, effectiveEnabled: next }
        : current.scope === "global"
          ? {
              globalHooksEnabled: next,
              effectiveHooksEnabled: projectHooksEnabledOf(current) ?? next,
            }
          : { projectHooksEnabled: next, effectiveHooksEnabled: next }),
    };
    finishToggle(
      current,
      fallback,
      flag === "enabled" ? `enabled: ${onOff(next)}` : `hooks.enabled: ${onOff(next)}`,
    );
  }

  function toggleGlobal(): void {
    const current = detail;
    if (current === null || completed || disposed) return;
    const globalFile =
      typeof current.globalFile === "string" && current.globalFile !== ""
        ? current.globalFile
        : current.scope === "global"
          ? current.file
          : null;
    if (!hasGlobalEntryOf(current) || globalFile === null) {
      status = { text: "no global entry; global enabled unchanged", kind: "error" };
      repaint();
      return;
    }
    const next = !(globalEnabledOf(current) ?? true);
    let ok = false;
    try {
      ok = toggleFlag(globalFile, textOf(current.entry.path), "enabled", next) === true;
    } catch {
      ok = false;
    }
    if (!ok) {
      failToggle(globalFile, "global enabled");
      return;
    }
    finishToggle(
      current,
      {
        ...current,
        globalFile,
        globalEnabled: next,
        effectiveEnabled: projectEnabledOf(current) ?? next,
        entry: current.scope === "global" ? { ...current.entry, enabled: next } : current.entry,
      },
      `global enabled: ${onOff(next)}`,
    );
  }

  function toggleProject(): void {
    const current = detail;
    if (current === null || completed || disposed) return;
    const projectFile =
      typeof current.projectFile === "string" && current.projectFile !== ""
        ? current.projectFile
        : current.scope === "project"
          ? current.file
          : null;
    if (projectFile === null) {
      status = { text: "no project registry; project enabled unchanged", kind: "error" };
      repaint();
      return;
    }
    // Flipping the effective value: with no project boolean it writes the opposite of the
    // effective (global/default) state; with one it flips that boolean. The project wins.
    const next = !effectiveEnabledOf(current);
    let ok = false;
    try {
      ok =
        toggleProjectOverride(
          projectFile,
          textOf(current.entry.path),
          textOf(current.entry.name),
          next,
        ) === true;
    } catch {
      ok = false;
    }
    if (!ok) {
      failToggle(projectFile, "project enabled");
      return;
    }
    finishToggle(
      current,
      {
        ...current,
        projectFile,
        projectEnabled: next,
        projectOverride: current.scope === "global" || current.projectOverride === true,
        effectiveEnabled: next,
        entry: current.scope === "project" ? { ...current.entry, enabled: next } : current.entry,
      },
      `project enabled: ${onOff(next)}`,
    );
  }

  function toggleProjectHooks(): void {
    const current = detail;
    if (current === null || completed || disposed) return;
    const projectFile =
      typeof current.projectFile === "string" && current.projectFile !== ""
        ? current.projectFile
        : current.scope === "project"
          ? current.file
          : null;
    if (projectFile === null) {
      status = { text: "no project registry; project hooks unchanged", kind: "error" };
      repaint();
      return;
    }
    // Flipping the effective hooks value: with no project boolean it writes the opposite of the
    // effective (global/default) state; with one it flips that boolean. The project wins.
    const next = !effectiveHooksEnabledOf(current);
    let ok = false;
    try {
      ok =
        toggleProjectHooksOverride(
          projectFile,
          textOf(current.entry.path),
          textOf(current.entry.name),
          next,
        ) === true;
    } catch {
      ok = false;
    }
    if (!ok) {
      failToggle(projectFile, "project hooks");
      return;
    }
    finishToggle(
      current,
      {
        ...current,
        projectFile,
        projectHooksEnabled: next,
        projectHooksOverride: current.scope === "global" || current.projectHooksOverride === true,
        effectiveHooksEnabled: next,
        entry:
          current.scope === "project"
            ? { ...current.entry, hooks: { ...current.entry.hooks, enabled: next } }
            : current.entry,
      },
      `project hooks: ${onOff(next)}`,
    );
  }

  function handleInput(data: string): void {
    if (completed || disposed || typeof data !== "string" || isRelease(data)) return;
    try {
      if (view === "hooks") {
        if (keyMatches(data, ["down", "ctrl+j"]) || data === "j") {
          repaintAfter(scrollHooks(1));
          return;
        }
        if (keyMatches(data, ["up", "ctrl+k"]) || data === "k") {
          repaintAfter(scrollHooks(-1));
          return;
        }
        if (keyMatches(data, ["ctrl+c"])) {
          close();
          return;
        }
        if (keyMatches(data, ["escape"])) backToDetail();
        return;
      }
      if (view === "detail") {
        if (keyMatches(data, ["ctrl+c"])) {
          close();
          return;
        }
        if (keyMatches(data, ["escape"])) {
          backToList();
          return;
        }
        if (keyMatches(data, ["enter", "return"])) {
          openHooks();
          return;
        }
        // The toggles: g flips the global entry, p the project override, h/t only its hooks,
        // o the project hooks override. No key anywhere mutates `available` or edits hook rules.
        if (data === "g") {
          toggleGlobal();
          return;
        }
        if (data === "p") {
          toggleProject();
          return;
        }
        if (data === "o") {
          toggleProjectHooks();
          return;
        }
        if (data === "h" || data === "t") toggle("hooksEnabled");
        return;
      }
      // List view: move, open, close. Toggle letters do nothing here.
      if (keyMatches(data, ["down", "ctrl+j"]) || data === "j") {
        repaintAfter(moveSelection(1));
        return;
      }
      if (keyMatches(data, ["up", "ctrl+k"]) || data === "k") {
        repaintAfter(moveSelection(-1));
        return;
      }
      if (keyMatches(data, ["escape", "ctrl+c"])) {
        close();
        return;
      }
      if (keyMatches(data, ["enter", "return"])) openDetail();
    } catch {
      // Input handling never breaks the host session.
    }
  }

  function invalidate(): void {
    // No painted frame is cached across renders; there is nothing to drop.
  }

  function dispose(): void {
    disposed = true;
  }

  return { render, handleInput, invalidate, dispose };
}
