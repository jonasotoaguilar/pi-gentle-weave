/**
 * The `/odd-tracked` panel (odd-tracked-command T1, S1/S5): a selector in
 * Pi's input slot, painted with the established skills-panel palette from
 * `lib/shared/tui-paint.ts` — rounded border frame carrying the title and
 * `esc`, dim `versioning:` label with a text value, the focused option on a
 * `selectedBg` band with a `▸` marker, and the lowercase legend
 * `↑↓ navigate · enter select · esc cancel`.
 *
 * Pure-ish like the skills panel: the status, theme, TUI helpers, row budget
 * and render/close callbacks are injected, and the only effect is the
 * injected `applyAction`. `esc`/`ctrl+c` close with no effect. Rendering and
 * input handling never throw.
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
} from "./shared/tui-paint.ts";
import { measure } from "./shared/view-layout.ts";

export type OddTrackedPanelState = "on" | "off" | "never" | "not-git";
export type OddTrackedAction = "on" | "off";

export interface OddTrackedPanelStatus {
  state: OddTrackedPanelState;
  /** Supporting row (policy source / local exclude note); rendered when non-empty. */
  detail?: string;
}

export interface OddTrackedPanelOutcome {
  ok?: boolean;
  message: string;
  kind?: "info" | "warning" | "error" | undefined;
}

export interface OddTrackedPanelOptions {
  status?: OddTrackedPanelStatus;
  theme?: unknown;
  helpers?: {
    visibleWidth?: (text: string) => number;
    truncateToWidth?: (text: string, width: number, ellipsis?: string) => string;
    matchesKey?: (data: string, name: string) => boolean;
    isKeyRelease?: (data: string) => boolean;
  };
  rowsAvailable?: number | (() => number);
  requestRender?: () => void;
  onClose?: (outcome?: OddTrackedPanelOutcome) => void;
  applyAction?: (action: OddTrackedAction) => Promise<OddTrackedPanelOutcome | string>;
  notify?: (message: string, kind?: "info" | "warning" | "error") => void;
}

export interface OddTrackedPanelComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
  dispose(): void;
}

const TITLE = "ODD versioning";
const FRAME_ROLE = "border";
const FRAME_SIDE = "│";
const MIN_WIDTH = 24;
const MAX_ROWS = 10;
const MIN_PANEL_ROWS = 5;
const DEFAULT_ROWS = 10;
const ENABLE_LABEL = "Enable odd versioning for this repository";
const DISABLE_LABEL = "Disable odd versioning for this repository";
const ACTIONS: readonly OddTrackedAction[] = ["on", "off"];
const ACTION_LABELS: Record<OddTrackedAction, string> = {
  on: ENABLE_LABEL,
  off: DISABLE_LABEL,
};
const FOOTER = Object.freeze([
  { key: "↑↓", text: "↑↓ navigate", short: "↑↓ navigate", priority: 100 },
  { key: "enter", text: "enter select", short: "enter select", priority: 80 },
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

function statusValue(state: OddTrackedPanelState): string {
  switch (state) {
    case "off":
      return "off (disabled for this repository)";
    case "never":
      return "never (ignored by gitignore)";
    case "not-git":
      return "unknown (not a git repository)";
    default:
      return "on";
  }
}

/** Mount the `/odd-tracked` selector panel. See the module header for the contract it keeps. */
export function createOddTrackedPanel(
  options: OddTrackedPanelOptions = {},
): OddTrackedPanelComponent {
  const opts = options !== null && typeof options === "object" ? options : {};
  const theme = guardedTheme(opts.theme);
  const helpers = opts.helpers !== null && typeof opts.helpers === "object" ? opts.helpers : {};
  const rowsAvailable = opts.rowsAvailable;
  const requestRender = typeof opts.requestRender === "function" ? opts.requestRender : null;
  const onClose = typeof opts.onClose === "function" ? opts.onClose : null;
  const applyAction = typeof opts.applyAction === "function" ? opts.applyAction : null;
  const notify = typeof opts.notify === "function" ? opts.notify : null;
  const status: OddTrackedPanelStatus =
    opts.status !== null && typeof opts.status === "object" ? opts.status : { state: "on" };
  const state: OddTrackedPanelState =
    status.state === "off" || status.state === "never" || status.state === "not-git"
      ? status.state
      : "on";
  const detail = sanitize(status.detail ?? "");

  let selected = 0;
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
    const valueRole = state === "on" ? "value" : "warning";
    const statusRow = composedRow(
      [
        { text: "versioning: ", role: "label" },
        { text: statusValue(state), role: valueRole },
      ],
      inner,
    );
    const detailLabel = state === "never" ? "policy: " : state === "off" ? "local: " : "";
    const detailRow =
      detail === ""
        ? []
        : [composedRow([{ text: `${detailLabel}${detail}`, role: "muted" }], inner)];
    const blank = frameRow(" ".repeat(inner));
    const options = ACTIONS.map((action, at) =>
      composedRow(
        [
          { text: at === selected ? "▸ " : "  ", role: "key" },
          { text: ACTION_LABELS[action], role: "value" },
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
      ...detailRow,
      blank,
      ...options,
      blank,
      legend,
      frameBottom(w),
    ];
    if (body.length <= available) return body;
    // Shrink in priority order: drop the blank separators, then the detail row,
    // keeping the frame, the status and both options visible whenever they fit.
    const shrunk = [frameTop(w), statusRow, ...options, legend, frameBottom(w)];
    if (shrunk.length <= available) return shrunk;
    return [frameTop(w), statusRow, ...options, legend, frameBottom(w)].slice(
      0,
      Math.max(1, available),
    );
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

  function close(outcome?: OddTrackedPanelOutcome): void {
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

  function applySelected(): void {
    if (completed || disposed || applying) return;
    const action = ACTIONS[selected] ?? "on";
    if (applyAction === null) {
      close(undefined);
      return;
    }
    applying = true;
    void (async () => {
      let outcome: OddTrackedPanelOutcome;
      try {
        const raw = await applyAction(action);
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
          message: message === "" ? "odd versioning could not be changed" : message,
          kind: "error",
        };
      }
      applying = false;
      const kind = outcome.kind ?? (outcome.ok === false ? "error" : "info");
      if (outcome.message !== "") safeNotify(outcome.message, kind);
      close(outcome);
    })();
  }

  function move(delta: number): void {
    const next = Math.max(0, Math.min(ACTIONS.length - 1, selected + delta));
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
