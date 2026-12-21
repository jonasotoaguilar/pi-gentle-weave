/**
 * The `/pr-strategy` panel: a selector in Pi's input slot, modelled on
 * `/odd-tracked` (`lib/odd-tracked-panel.ts`) — rounded border frame carrying
 * the title and `esc`, a `mode:` status row with a source line naming where
 * the mode came from (`project override`, `global default`, `built-in default`),
 * the four modes by their short labels, the focused option on a `selectedBg`
 * band with a `▸` marker, and the lowercase legend `↑↓ navigate · enter project ·
 * d global default · x clear override · esc cancel`.
 *
 * Pure-ish like the odd-tracked panel: the current mode, its source, theme, TUI
 * helpers, row budget and callbacks are injected, and the only effects are the
 * injected `applyMode` (project override), `applyGlobalMode` (user-wide default)
 * and `clearProjectMode` (drop the repo override). `esc`/`ctrl+c` close with no
 * effect. Rendering and input handling never throw.
 */

// biome-ignore-all lint/suspicious/noControlCharactersInRegex: sanitizes terminal escape and control characters from status text

import {
  description,
  key,
  label,
  legendRow,
  paint,
  value as paintValue,
  title,
} from "../shared/tui-paint.ts";
import { measure } from "../shared/view-layout.ts";
import {
  PR_STRATEGY_MODES,
  type PrStrategyMode,
  type PrStrategyModeSource,
} from "./pr-strategy-mode.ts";

export interface PrStrategyPanelOutcome {
  ok?: boolean;
  message: string;
  kind?: "info" | "warning" | "error" | undefined;
}

export interface PrStrategyPanelOptions {
  /** The currently active mode; shown in the status row and marked in the list. */
  mode?: PrStrategyMode;
  /** Where the active mode came from: the repo override, the user-wide default, or the built-in mean. */
  modeSource?: PrStrategyModeSource;
  /** The user-wide default in force; shown beside a project override. */
  globalMode?: PrStrategyMode;
  theme?: unknown;
  helpers?: {
    visibleWidth?: (text: string) => number;
    truncateToWidth?: (text: string, width: number, ellipsis?: string) => string;
    matchesKey?: (data: string, name: string) => boolean;
    isKeyRelease?: (data: string) => boolean;
  };
  rowsAvailable?: number | (() => number);
  requestRender?: () => void;
  onClose?: (outcome?: PrStrategyPanelOutcome) => void;
  applyMode?: (mode: PrStrategyMode) => Promise<PrStrategyPanelOutcome | string>;
  /** `d`: persist the focused mode as the user-wide default. */
  applyGlobalMode?: (mode: PrStrategyMode) => Promise<PrStrategyPanelOutcome | string>;
  /** `x`: drop the repository override so it inherits the global default again. */
  clearProjectMode?: () => Promise<PrStrategyPanelOutcome | string>;
  notify?: (message: string, kind?: "info" | "warning" | "error") => void;
}

export interface PrStrategyPanelComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
  dispose(): void;
}

const TITLE = "PR strategy";
const MODE_LABELS: Record<PrStrategyMode, string> = {
  ask: "Ask",
  "single-pr": "Single PR",
  "stacked-main": "Stacked to main",
  "feature-main": "Feature branch chain",
};
const FRAME_ROLE = "border";
const FRAME_SIDE = "│";
const MIN_WIDTH = 24;
const MAX_ROWS = 12;
const MIN_PANEL_ROWS = 6;
const DEFAULT_ROWS = 12;
const FOOTER = Object.freeze([
  { key: "↑↓", text: "↑↓ navigate", short: "↑↓ navigate", priority: 100 },
  { key: "enter", text: "enter project", short: "enter project", priority: 80 },
  { key: "d", text: "d global default", short: "d global", priority: 70 },
  { key: "x", text: "x clear override", short: "x clear", priority: 50 },
  { key: "esc", text: "esc cancel", short: "esc cancel", priority: 60 },
]);

const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function sanitize(value: unknown): string {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  return text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(CONTROL_CHARS, " ");
}

/** Guarded theme (host Theme methods need their receiver); hostile themes degrade to plain text. */
function guardedTheme(theme: unknown) {
  const source: Record<string, unknown> =
    theme !== null && typeof theme === "object" ? (theme as Record<string, unknown>) : {};
  const call = (name: string, role: string | undefined, text: string): string => {
    try {
      const fn = source[name];
      if (typeof fn === "function") {
        const painted =
          name === "bold"
            ? (fn as (this: unknown, v: string) => unknown).call(source, text)
            : (fn as (this: unknown, r: string, v: string) => unknown).call(
                source,
                role ?? "",
                text,
              );
        if (typeof painted === "string") return painted;
      }
    } catch {
      // Plain text.
    }
    return String(text);
  };
  return {
    fg: (role: string, text: string) => call("fg", role, text),
    bg: (role: string, text: string) => call("bg", role, text),
    bold: (text: string) => call("bold", undefined, text),
  };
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
    case "\n":
      return "enter";
    case "\u0003":
      return "ctrl+c";
    default:
      return data;
  }
}

/** Mount the `/pr-strategy` selector panel. See the module header for the contract it keeps. */
export function createPrStrategyPanel(
  options: PrStrategyPanelOptions = {},
): PrStrategyPanelComponent {
  const opts = options !== null && typeof options === "object" ? options : {};
  const theme = guardedTheme(opts.theme);
  const helpers = opts.helpers !== null && typeof opts.helpers === "object" ? opts.helpers : {};
  const rowsAvailable = opts.rowsAvailable;
  const requestRender = typeof opts.requestRender === "function" ? opts.requestRender : null;
  const onClose = typeof opts.onClose === "function" ? opts.onClose : null;
  const applyMode = typeof opts.applyMode === "function" ? opts.applyMode : null;
  const applyGlobalMode = typeof opts.applyGlobalMode === "function" ? opts.applyGlobalMode : null;
  const clearProjectMode =
    typeof opts.clearProjectMode === "function" ? opts.clearProjectMode : null;
  const notify = typeof opts.notify === "function" ? opts.notify : null;
  const current: PrStrategyMode = (PR_STRATEGY_MODES as readonly string[]).includes(
    String(opts.mode ?? ""),
  )
    ? (opts.mode as PrStrategyMode)
    : "ask";
  const modeSource: PrStrategyModeSource =
    opts.modeSource === "project" || opts.modeSource === "global" ? opts.modeSource : "default";
  const globalMode: PrStrategyMode = (PR_STRATEGY_MODES as readonly string[]).includes(
    String(opts.globalMode ?? ""),
  )
    ? (opts.globalMode as PrStrategyMode)
    : "ask";
  const sourceText =
    modeSource === "project"
      ? `source: project override · global: ${globalMode}`
      : modeSource === "global"
        ? "source: global default"
        : "source: built-in default";

  let selected = Math.max(0, PR_STRATEGY_MODES.indexOf(current));
  let completed = false;
  let disposed = false;
  let applying = false;

  function repaint(): void {
    try {
      requestRender?.();
    } catch {
      // A hostile host callback never breaks the panel.
    }
  }

  function availableRowsValue(): number {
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
    return Math.max(0, Math.min(MAX_ROWS, Math.floor(value)));
  }

  function truncate(text: string, width: number): string {
    if (width <= 0) return "";
    try {
      if (typeof helpers.truncateToWidth === "function") {
        const cut = helpers.truncateToWidth(text, width, "…");
        if (typeof cut === "string") return cut;
      }
    } catch {
      // Codepoint fallback below.
    }
    const chars = [...text];
    return chars.length > width ? `${chars.slice(0, Math.max(0, width - 1)).join("")}…` : text;
  }

  function clip(text: string, room: number): string {
    const value = sanitize(text);
    if (room <= 0) return "";
    return measure(helpers, value) <= room ? value : truncate(value, room);
  }

  function frameTop(width: number): string {
    const shown = clip(TITLE, Math.max(1, width - 11));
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
      const painted = theme.bg("selectedBg", paintedContent);
      return typeof painted === "string" ? painted : paintedContent;
    } catch {
      return paintedContent;
    }
  }

  type Seg = { text: string; role: "label" | "value" | "muted" | "key" | "warning" };
  function paintSeg(seg: Seg): string {
    switch (seg.role) {
      case "label":
        return label(theme, seg.text);
      case "muted":
        return description(theme, seg.text);
      case "key":
        return key(theme, seg.text);
      case "warning":
        return paint(theme, "warning", seg.text);
      default:
        return paintValue(theme, seg.text);
    }
  }

  function composedRow(segments: readonly Seg[], inner: number, focused = false): string {
    const kept: Seg[] = [];
    let room = Math.max(0, inner);
    for (const seg of segments) {
      if (room <= 0) break;
      const text = sanitize(seg.text);
      if (text === "") continue;
      if (measure(helpers, text) <= room) {
        kept.push({ text, role: seg.role });
        room -= measure(helpers, text);
      } else {
        kept.push({ text: truncate(text, room), role: seg.role });
        room = 0;
      }
    }
    const used = kept.reduce((sum, seg) => sum + measure(helpers, seg.text), 0);
    const painted = `${kept.map(paintSeg).join("")}${" ".repeat(Math.max(0, inner - used))}`;
    return frameRow(focused ? bgBand(painted) : painted);
  }

  function renderInner(width: number): string[] {
    const w = Number.isFinite(Number(width)) ? Math.floor(Number(width)) : 0;
    if (w <= 0) return [];
    const available = availableRowsValue();
    if (w < MIN_WIDTH || available < MIN_PANEL_ROWS) {
      const line = clip(`${TITLE} — enlarge the terminal`, w);
      return [line + " ".repeat(Math.max(0, w - measure(helpers, line)))];
    }
    const inner = Math.max(1, w - 4);
    const statusRow = composedRow(
      [
        { text: "mode: ", role: "label" },
        { text: current, role: "value" },
      ],
      inner,
    );
    const sourceRow = composedRow([{ text: sourceText, role: "muted" }], inner);
    const blank = frameRow(" ".repeat(inner));
    const options = PR_STRATEGY_MODES.map((mode, at) =>
      composedRow(
        [
          { text: at === selected ? "▸ " : "  ", role: "key" },
          { text: MODE_LABELS[mode], role: "value" },
        ],
        inner,
        at === selected,
      ),
    );
    const legendText = legendRow(theme, FOOTER, inner, (t: string) => measure(helpers, t));
    const legend = frameRow(
      `${legendText}${" ".repeat(Math.max(0, inner - measure(helpers, legendText)))}`,
    );
    const body = [
      frameTop(w),
      statusRow,
      sourceRow,
      blank,
      ...options,
      blank,
      legend,
      frameBottom(w),
    ];
    if (body.length <= available) return body;
    // Shrink like /odd-tracked: drop the blank separators, then the source row,
    // keeping the frame, status, every option and the legend visible whenever they fit.
    const withoutSeparators = [
      frameTop(w),
      statusRow,
      sourceRow,
      ...options,
      legend,
      frameBottom(w),
    ];
    if (withoutSeparators.length <= available) return withoutSeparators;
    const shrunk = [frameTop(w), statusRow, ...options, legend, frameBottom(w)];
    if (shrunk.length <= available) return shrunk;
    return shrunk.slice(0, Math.max(1, available));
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
        // Fall through to the raw spelling.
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

  function close(outcome?: PrStrategyPanelOutcome): void {
    if (completed || disposed) return;
    completed = true;
    repaint();
    try {
      onClose?.(outcome);
    } catch {
      // A settled panel is not a failed panel.
    }
  }

  function safeNotify(message: string, kind: "info" | "warning" | "error"): void {
    try {
      notify?.(message, kind);
    } catch {
      // A dead UI never fails the command.
    }
  }

  function settle(
    work: (() => Promise<PrStrategyPanelOutcome | string>) | null,
    fallbackMessage: string,
  ): void {
    if (completed || disposed || applying) return;
    if (work === null) {
      close(undefined);
      return;
    }
    applying = true;
    void (async () => {
      let outcome: PrStrategyPanelOutcome;
      try {
        const raw = await work();
        outcome =
          typeof raw === "string"
            ? { ok: true, message: raw, kind: "info" }
            : {
                ok: raw?.ok !== false,
                message: sanitize(raw?.message ?? ""),
                kind: raw?.kind,
              };
      } catch (error) {
        const message = sanitize(
          error instanceof Error ? error.message : String(error ?? "unknown error"),
        );
        outcome = {
          ok: false,
          message: message === "" ? fallbackMessage : message,
          kind: "error",
        };
      }
      applying = false;
      const kind = outcome.kind ?? (outcome.ok === false ? "error" : "info");
      if (outcome.message !== "") safeNotify(outcome.message, kind);
      close(outcome);
    })();
  }

  function selectedMode(): PrStrategyMode {
    return PR_STRATEGY_MODES[selected] ?? "ask";
  }

  function applySelected(): void {
    const mode = selectedMode();
    settle(
      applyMode === null ? null : () => applyMode(mode),
      "pr-strategy mode could not be changed",
    );
  }

  function applyGlobal(): void {
    const mode = selectedMode();
    settle(
      applyGlobalMode === null ? null : () => applyGlobalMode(mode),
      "pr-strategy global default could not be changed",
    );
  }

  function clearOverride(): void {
    settle(
      clearProjectMode === null ? null : () => clearProjectMode(),
      "pr-strategy project override could not be cleared",
    );
  }

  function move(delta: number): void {
    const next = Math.max(0, Math.min(PR_STRATEGY_MODES.length - 1, selected + delta));
    if (next === selected) return;
    selected = next;
    repaint();
  }

  function handleInput(data: string): void {
    if (completed || disposed || applying || typeof data !== "string" || isRelease(data)) return;
    try {
      if (keyMatches(data, ["escape", "ctrl+c"])) {
        close(undefined);
        return;
      }
      if (keyMatches(data, ["down"]) || data === "j") {
        move(1);
        return;
      }
      if (keyMatches(data, ["up"]) || data === "k") {
        move(-1);
        return;
      }
      if (keyMatches(data, ["enter", "return"])) applySelected();
      else if (data === "d") applyGlobal();
      else if (data === "x") clearOverride();
    } catch {
      // Input handling never breaks the host session.
    }
  }

  function invalidate(): void {
    // No painted frame is cached across renders.
  }

  function dispose(): void {
    disposed = true;
  }

  return { render, handleInput, invalidate, dispose };
}
