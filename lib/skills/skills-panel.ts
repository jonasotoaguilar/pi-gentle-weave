/**
 * The `/skills` panel (T3, S9, S10): a boxed card over the available skills of
 * both scopes, with a read-only detail view and toggles for the whole skill
 * (`enabled`, S4) and only its hooks (`hooks.enabled`, S6).
 *
 * The panel is pure-ish: entries, their loader, the theme, the TUI helpers and
 * the render/close callbacks are injected, and the only disk write it can make
 * is `setSkillFlag` on the registry file of the entry's own scope. `available`
 * is automatic (S5): no key here can change it, and the list only ever shows
 * entries where it is `true`. Rendering is paint-last — plain text is measured,
 * clipped and padded first, then painted through the card/paint helpers — and
 * never throws, whatever a malformed entry or a hostile theme does.
 */

// biome-ignore-all lint/suspicious/noControlCharactersInRegex: sanitizes terminal escape and control characters from registry text

import { CARD_TONE, cardBottom, cardInnerWidth, cardLine, cardTop } from "../cards/shell-card.ts";
import { highlight, label, legendRow, paint, value } from "../shared/tui-paint.ts";
import { measure, scrollWindow } from "../shared/view-layout.ts";
import { type SkillRegistryEntry, type SkillScope, setSkillFlag } from "./skill-registry.ts";

/** One registry entry paired with the scope whose file holds it, so a toggle writes that file. */
export interface ScopedSkillEntry {
  entry: SkillRegistryEntry;
  scope: SkillScope;
  file: string;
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
}

export interface SkillsPanelComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
  dispose(): void;
}

const TITLE = "Skills";
const LIST_SUBTITLE = "Available skills";
const EMPTY_TEXT = "No available skills.";
// The tone every informational card uses; its frame role is the theme's plain `border`.
const TONE = CARD_TONE.INFO;
const FRAME_ROLE = "border";
const FRAME_SIDE = "│";
// Rows the card spends on chrome: top rule, one blank row, footer legend, bottom rule.
const CHROME_ROWS = 4;
const MIN_CARD_HEIGHT = CHROME_ROWS + 2;
const MIN_WIDTH = 20;
// The detail view stacks every configured hook rule, so the card may grow
// taller than the files scope step's budget.
const MAX_CARD_HEIGHT = 36;
const DEFAULT_ROWS = 24;
// Fixed tool order for the read-only hook listing (S10).
const TOOLS = ["bash", "read", "write", "edit"] as const;

const LIST_FOOTER = Object.freeze([
  { key: "↑↓", text: "↑↓ move", short: "↑↓", priority: 100 },
  { key: "enter", text: "enter open", short: "enter", priority: 80 },
  { key: "esc", text: "esc close", short: "esc", priority: 60 },
]);
const DETAIL_FOOTER = Object.freeze([
  { key: "space", text: "space toggle skill", short: "space skill", priority: 100 },
  { key: "h", text: "h toggle hooks", short: "h hooks", priority: 90 },
  { key: "esc", text: "esc back", short: "esc", priority: 80 },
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

/** Only the entries Pi currently loads (`available === true`, S5/S9), in list order. */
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
        const painted =
          name === "bold"
            ? (fn as (value: string) => unknown)(text)
            : (fn as (role: string, value: string) => unknown)(role ?? "", text);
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

  let entries = availableScopedSkills(opts.entries);
  let selected = 0;
  let view: "list" | "detail" = "list";
  let detail: ScopedSkillEntry | null = null;
  let detailOffset = 0;
  let lastBodyRows = 10;
  let status: { text: string; kind: "info" | "error" } | null = null;
  let completed = false;
  let disposed = false;

  // The measurement seam the card substrate takes: the same injected helpers the
  // rows are measured with, so a paint and a clip can never disagree.
  const metrics = {
    visibleWidth: (text: string) => measure(helpers, text),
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
    wrapTextWithAnsi(text: string, width: number) {
      try {
        if (typeof helpers.wrapTextWithAnsi === "function") {
          const rows = helpers.wrapTextWithAnsi(text, width);
          if (Array.isArray(rows)) return rows;
        }
      } catch {
        // Fall through to the plain codepoint split.
      }
      const chars = [...String(text)];
      const rows: string[] = [];
      for (let at = 0; at < chars.length; at += Math.max(1, width))
        rows.push(chars.slice(at, at + Math.max(1, width)).join(""));
      return rows.length > 0 ? rows : [""];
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

  function cardHeight(): number {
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
    return Math.max(0, Math.min(MAX_CARD_HEIGHT, Math.floor(value)));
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

  // One row of the card's body, framed with the same chrome `cardLine` draws.
  function frameRow(paintedContent: string): string {
    const side = paint(theme, FRAME_ROLE, FRAME_SIDE);
    return `${side} ${paintedContent} ${side}`;
  }

  function plainRow(text: string, inner: number): string {
    return frameRow(value(theme, padPlain(clipPlain(text, inner), inner)));
  }

  function listRowPlain(scoped: ScopedSkillEntry, isFocused: boolean): string {
    const entry = scoped.entry;
    const hooks = safeHooks(entry);
    const flags = `${entry.enabled === false ? " disabled" : ""}${hooks.enabled === false ? " hooks off" : ""}`;
    return `${isFocused ? "▸ " : "  "}${textOf(entry.name)} [${scoped.scope}]${flags}`;
  }

  function listBody(width: number, inner: number, bodyRows: number): string[] {
    const lines: string[] = [];
    if (entries.length === 0) {
      if (bodyRows > 0) {
        lines.push(frameRow(label(theme, padPlain(clipPlain(EMPTY_TEXT, inner), inner))));
      }
    } else if (bodyRows > 0) {
      const focusedIndex = clampedSelected();
      const costs = entries.map(() => 1);
      let window = scrollWindow(costs, { budget: bodyRows, index: focusedIndex });
      // Indicators cost two rows; reserve them only when there is something to
      // point at and enough body left for them to be honest.
      if ((window.above || window.below) && bodyRows >= 4) {
        window = scrollWindow(costs, { budget: bodyRows - 2, index: focusedIndex });
      }
      if (window.above && lines.length < bodyRows) {
        lines.push(cardLine(`  ↑ ${window.start} more`, TONE, theme, width, metrics, "muted"));
      }
      for (let index = window.start; index < window.end; index += 1) {
        const scoped = entries[index] as ScopedSkillEntry;
        const isFocused = index === focusedIndex;
        const plain = padPlain(clipPlain(listRowPlain(scoped, isFocused), inner), inner);
        lines.push(
          isFocused ? frameRow(highlight(theme, plain, true)) : frameRow(value(theme, plain)),
        );
      }
      if (window.below && lines.length < bodyRows) {
        lines.push(
          cardLine(`  ↓ ${entries.length - window.end} more`, TONE, theme, width, metrics, "muted"),
        );
      }
    }
    while (lines.length < bodyRows) lines.push(cardLine("", TONE, theme, width, metrics));
    return lines.slice(0, bodyRows);
  }

  function detailLines(scoped: ScopedSkillEntry): string[] {
    const entry = scoped.entry;
    const hooks = safeHooks(entry);
    const lines: string[] = [
      `${textOf(entry.name)} [${scoped.scope}]`,
      `path: ${textOf(entry.path)}`,
      `enabled: ${onOff(entry.enabled !== false)}`,
      `hooks.enabled: ${onOff(hooks.enabled)}`,
      `available: ${entry.available === true ? "true" : "false"} (automatic, read-only)`,
      "",
      "prompt:",
    ];
    if (hooks.prompt.length === 0) {
      lines.push("  (none)");
    } else {
      for (const rule of hooks.prompt) lines.push(`  - ${rule}`);
    }
    for (const phase of ["pretool", "posttool"] as const) {
      lines.push(`${phase}:`);
      for (const tool of TOOLS) {
        const rules = hooks[phase][tool] ?? [];
        if (rules.length === 0) {
          lines.push(`  ${tool}: (none)`);
        } else {
          lines.push(`  ${tool}:`);
          for (const rule of rules) lines.push(`    - ${rule}`);
        }
      }
    }
    return lines;
  }

  function detailBody(inner: number, bodyRows: number): string[] {
    const current = detail ?? focused();
    const all = current === null ? [] : detailLines(current);
    const maxStart = Math.max(0, all.length - bodyRows);
    if (detailOffset > maxStart) detailOffset = maxStart;
    if (detailOffset < 0) detailOffset = 0;
    const lines = all
      .slice(detailOffset, detailOffset + bodyRows)
      .map((line) => plainRow(line, inner));
    return lines;
  }

  function footerRow(inner: number): string {
    const legend = legendRow(
      theme,
      view === "detail" ? DETAIL_FOOTER : LIST_FOOTER,
      inner,
      (text: string) => measure(helpers, text),
    );
    return frameRow(padPlain(legend, inner));
  }

  function renderInner(width: number): string[] {
    const w = Number.isFinite(Number(width)) ? Math.floor(Number(width)) : 0;
    if (w <= 0) return [];
    const height = cardHeight();
    if (height <= 0) return [];
    if (w < MIN_WIDTH || height < MIN_CARD_HEIGHT) {
      return [padPlain(clipPlain(`${TITLE} — enlarge the terminal`, w), w)];
    }
    const inner = cardInnerWidth(w);
    const bodyRows = Math.max(0, height - CHROME_ROWS - (status === null ? 0 : 1));
    lastBodyRows = Math.max(1, bodyRows);
    const body =
      view === "detail"
        ? (() => {
            const rows = detailBody(inner, bodyRows);
            while (rows.length < bodyRows) rows.push(cardLine("", TONE, theme, w, metrics));
            return rows.slice(0, bodyRows);
          })()
        : listBody(w, inner, bodyRows);
    const subtitle =
      view === "detail"
        ? sanitize(textOf((detail ?? focused())?.entry.name ?? TITLE))
        : LIST_SUBTITLE;
    return [
      cardTop({ title: TITLE, subtitle, tone: TONE }, theme, w, undefined, metrics),
      cardLine("", TONE, theme, w, metrics),
      ...body,
      ...(status === null
        ? []
        : [
            cardLine(
              sanitize(status.text),
              TONE,
              theme,
              w,
              metrics,
              status.kind === "error" ? "error" : "muted",
            ),
          ]),
      footerRow(inner),
      cardBottom(TONE, theme, w, undefined, metrics),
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

  function scrollDetail(delta: number): boolean {
    const current = detail ?? focused();
    if (current === null) return false;
    const total = detailLines(current).length;
    const maxStart = Math.max(0, total - lastBodyRows);
    const next = Math.max(0, Math.min(maxStart, detailOffset + delta));
    if (next === detailOffset) return false;
    detailOffset = next;
    return true;
  }

  function close(): void {
    if (completed || disposed) return;
    completed = true;
    repaint();
    try {
      onClose?.();
    } catch {
      // A settled overlay is not a failed panel.
    }
  }

  function openDetail(): void {
    const scoped = focused();
    if (scoped === null) return;
    detail = scoped;
    view = "detail";
    detailOffset = 0;
    status = null;
    repaint();
  }

  function backToList(): void {
    view = "list";
    detail = null;
    status = null;
    reloadEntries();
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
      const base = sanitize(current.file).split(/[\\/]/).pop() ?? "registry";
      status = {
        text: `Could not update ${base}; ${flag === "enabled" ? "enabled" : "hooks.enabled"} unchanged`,
        kind: "error",
      };
      repaint();
      return;
    }
    reloadEntries();
    const found = entries.find((candidate) => sameSkill(candidate, current));
    if (found !== undefined) {
      detail = found;
      const at = entries.findIndex((candidate) => sameSkill(candidate, current));
      if (at >= 0) selected = at;
    } else {
      detail = {
        ...current,
        entry:
          flag === "enabled"
            ? { ...current.entry, enabled: next }
            : { ...current.entry, hooks: { ...current.entry.hooks, enabled: next } },
      };
    }
    status = {
      text: flag === "enabled" ? `enabled: ${onOff(next)}` : `hooks.enabled: ${onOff(next)}`,
      kind: "info",
    };
    repaint();
  }

  function handleInput(data: string): void {
    if (completed || disposed || typeof data !== "string" || isRelease(data)) return;
    try {
      if (view === "detail") {
        if (keyMatches(data, ["down", "ctrl+j"]) || data === "j") {
          repaintAfter(scrollDetail(1));
          return;
        }
        if (keyMatches(data, ["up", "ctrl+k"]) || data === "k") {
          repaintAfter(scrollDetail(-1));
          return;
        }
        if (keyMatches(data, ["ctrl+c"])) {
          close();
          return;
        }
        if (keyMatches(data, ["escape"])) {
          backToList();
          return;
        }
        // The toggles: space/e flips the whole skill, h/t only its hooks.
        // No key anywhere mutates `available` (S5) or edits hook rules (S10).
        if (data === " " || data === "e" || keyMatches(data, ["space"])) {
          toggle("enabled");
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
