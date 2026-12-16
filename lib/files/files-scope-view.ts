// @ts-nocheck
// Vendored from pi-odd-workspace lib/files panel modules (upstream tsconfig strict:false).
// The worktree scope step — the single-choice card `/files` opens behind.
// It opens on EVERY invocation, and `a` toggles its rows between the
// checkouts the session registered (the default rows) and every worktree of the
// clone. Only the default rows are read before the step paints; the wider list is READ ON
// DEMAND, the first time `a` is pressed, because it costs two bounded Git reads per
// checkout. It knows only about scopes,
// 164 ms). It knows only about scopes, never about Git or the Pi session: the
// wiring resolves the repository, its checkouts, their uncommitted counts and
// their Git detail, and this component orders, paints and routes them.
//
// Ported from the read-only reference (`lib/file-scope-view.ts`), on this
// package's substrate instead of gentle-shell's palette card: `lib/cards/shell-card.ts`
// draws the top and bottom rules and the one-role rows, `lib/shared/tui-paint.ts` paints
// the label/count pair, the focused band and the footer legend, and
// `lib/shared/view-layout.ts` owns the measurement and the list window.
//
// PAINT LAST: every row is measured and padded as PLAIN
// text and painted afterwards, so the helpers never measure an escape sequence
// this repo composed. The scope rows and the footer are the two rows carrying
// more than one tone, and they are framed here with the card's own `│ ` / ` │`
// chrome, exactly the cells `cardLine` draws, because a row with a label, a
// right-aligned count and a selection band cannot be one role.
// biome-ignore-all lint/suspicious/noControlCharactersInRegex: sanitizes terminal escape and control characters

import { CARD_TONE, cardBottom, cardInnerWidth, cardLine, cardTop } from "../cards/shell-card.ts";
import { highlight, key, label, legendRow, paint, value } from "../shared/tui-paint.ts";
import { measure, scrollWindow } from "../shared/view-layout.ts";
import { countCell, orderScopes, scopeDetailLine } from "./files-scope-detail.ts";

const TITLE = "Files";
const SUBTITLE = "Choose a scope";
const EMPTY_TEXT = "No checkouts to choose from.";
// The tone every informational card uses; its frame role is the theme's plain
// `border` (lib/cards/shell-card.ts FRAME_ROLE), which is why the side cells below are
// painted with that one role.
const TONE = CARD_TONE.INFO;
const FRAME_ROLE = "border";
const FRAME_SIDE = "│";
// The rows the card spends on chrome: the top rule, one blank row, the detail
// line, the footer legend and the bottom rule. One scope row needs one more.
const CHROME_ROWS = 5;
const MIN_CARD_HEIGHT = CHROME_ROWS + 1;
// Narrower than this and the card cannot hold a label and its count.
const MIN_WIDTH = 20;
const MAX_CARD_HEIGHT = 24;
// 0-based row of the first scope: the top rule and the blank row precede it.
const BODY_TOP = 2;
const MARKER_WIDTH = 2;
const KEY_ROLE = "accent";

// One option per key (the package's own footer rule): arrows move, enter
// opens, esc closes. `ctrl+j`/`ctrl+k` and `ctrl+c` keep working unadvertised.
const FOOTER_ENTRIES = Object.freeze([
  { key: "↑/↓", text: "↑/↓ move", short: "↑/↓", priority: 100 },
  { key: "enter", text: "enter open", short: "enter", priority: 80 },
  { key: "esc", text: "esc close", short: "esc", priority: 60 },
]);
// The toggle's own entry, spliced after the move keys by `footerEntries`.
// Its words name the list the key switches TO, so the footer always says where
// the key goes, never where it is; while the on-demand read runs the entry
// says it is reading that list, so a press never looks like a dead key.
const TOGGLE_PRIORITY = 90;
const LIST_TOGGLE = "a";
// The one line a failed read leaves on the card. The rows above it are still
// the registered list, and the key is offered again, so the failure costs nothing
// but the sentence.
const ALL_READ_FAILED = "Cannot read every worktree";

// The card substrate and the palette both call the injected theme directly, and
// only the palette guards a throwing one. The view wraps it once here, so a
// missing, partial or hostile theme leaves the text plain instead of breaking a
// render — the same guarantee `lib/shared/tui-paint.ts` gives on its own.
function guardedTheme(theme) {
  const source = theme !== null && typeof theme === "object" ? theme : {};
  const call = (name, role, text) => {
    try {
      if (typeof source[name] === "function") {
        const painted = name === "bold" ? source[name](text) : source[name](role, text);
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

// The sanitizer a terminal value passes before it is measured: no escape
// sequence and no control character reaches a painted row, so a branch name can
// never move the cursor or break the frame.
function sanitize(value) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  return text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
}

/** The seams, readers and callbacks the wiring injects into the scope step; each is the host's or the extension's own. */
interface FilesScopeViewOptions {
  scopes?: unknown[];
  loadAllScopes?: () => unknown;
  theme?: unknown;
  rowsAvailable?: number | (() => number);
  helpers?: Record<string, unknown>;
  now?: number;
  onSelect?: (scope: unknown) => void;
  onClose?: () => void;
  requestRender?: () => void;
}

/**
 * Mount the scope step.
 *
 * @param {object} options
 * @param {Array<{root: string, label: string, kind: 'main'|'worktree', lastModifiedMs: number, detail?: object}>} options.scopes
 *   the candidate scopes, in any order; `main` always leads and the rest follow
 *   by recency.
 * @param {Function} [options.loadAllScopes] reads every worktree of the
 *   clone, the list `a` toggles to, the first time the key is pressed — a value or
 *   a promise of one. Absent means the key is not offered at all; asked once per
 *   open, and asked again only after a failed read.
 * @param {object} [options.theme] the host theme; a missing or hostile one leaves text plain.
 * @param {number|Function} [options.rowsAvailable] the terminal rows the host offers, or a reader for them.
 * @param {object} [options.helpers] `visibleWidth`/`truncateToWidth`/`matchesKey`/`isKeyRelease`, injected.
 * @param {number} [options.now] the clock the detail line's age reads once; defaults to `Date.now()`.
 * @param {Function} [options.onSelect] called with the chosen scope.
 * @param {Function} [options.onClose] called when the step closes without a choice.
 * @param {Function} [options.requestRender] called when a key or mouse event changed what is painted.
 * @returns {{render: Function, handleInput: Function, handleMouse: Function, invalidate: Function, dispose: Function}}
 */
function createFilesScopeView(options = {}) {
  const opts: FilesScopeViewOptions =
    options !== null && typeof options === "object" ? options : {};
  const theme = guardedTheme(opts.theme);
  const helpers: Record<string, unknown> =
    opts.helpers !== null && typeof opts.helpers === "object" ? opts.helpers : {};
  const rowsAvailable = opts.rowsAvailable;
  const onSelect = typeof opts.onSelect === "function" ? opts.onSelect : null;
  const onClose = typeof opts.onClose === "function" ? opts.onClose : null;
  const requestRender = typeof opts.requestRender === "function" ? opts.requestRender : null;
  // The two lists. `registered` is the default (the session's own checkout
  // plus the worktrees it registered) and `all` is every worktree of the clone,
  // which the wiring hands over as a READER and which stays null until the
  // first `a` press has its answer. No second reader means no key at all.
  const loadAllScopes = typeof opts.loadAllScopes === "function" ? opts.loadAllScopes : null;
  const lists = {
    registered: orderScopes(Array.isArray(opts.scopes) ? opts.scopes.slice() : []),
    all: null,
  };
  // The read's own state — `idle`, `reading` (the press is waiting for it),
  // `ready` (the answer is kept for this open) and `failed` (one line names it, and
  // the next press reads again).
  let allState = "idle";
  let allError: unknown;
  // The root the pending press was made from, so the answer lands with the cursor
  // on the same scope the press left it on.
  let allRoot: unknown;
  let active = "registered";
  const scopes = () => (active === "all" && lists.all !== null ? lists.all : lists.registered);
  // The age is computed once when the step opens and never refreshed live.
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();

  let selected = 0;
  let hovered: unknown;
  let pointerFrame: unknown;
  let completed = false;
  let disposed = false;

  const CARD = Object.freeze({ title: TITLE, subtitle: SUBTITLE, tone: TONE });

  function repaint() {
    try {
      if (requestRender !== null) requestRender();
    } catch {
      // A hostile host callback never breaks the step.
    }
  }

  function clampedSelected() {
    const rows = scopes();
    if (rows.length === 0) return 0;
    return Math.max(0, Math.min(rows.length - 1, selected));
  }

  function moveSelection(delta) {
    const rows = scopes();
    if (rows.length === 0) return false;
    const next = Math.max(0, Math.min(rows.length - 1, selected + delta));
    if (next === selected) return false;
    selected = next;
    return true;
  }

  // `a` switches the rows between the two lists, and that stays true while the wider one is
  // read on demand: the press asks for it (once), paints that it is reading, and the answer
  // lands as the switch. A scope both lists carry (matched
  // by its root) keeps the cursor; otherwise the cursor goes back to the first row,
  // so the step never leaves the focus on a row nobody can see.
  function focusRoot(root) {
    const rows = scopes();
    const at =
      typeof root === "string"
        ? rows.findIndex(
            (scope) => scope !== null && typeof scope === "object" && scope.root === root,
          )
        : -1;
    selected = Math.max(at, 0);
  }

  function toggleList() {
    if (loadAllScopes === null) return false;
    // The root is read from the list on screen BEFORE the switch, so the cursor is
    // matched against the list the press came from.
    if (active === "all") {
      const root = focusedRoot();
      active = "registered";
      focusRoot(root);
      return true;
    }
    // The answer is kept for this open, so this path never reads at all.
    if (allState === "ready" && lists.all !== null) {
      const root = focusedRoot();
      active = "all";
      focusRoot(root);
      return true;
    }
    // ONE request per open — a second press while the read runs is not another
    // read, and it is not a switch to a list that does not exist yet.
    if (allState === "reading") return false;
    startAllRead(focusedRoot());
    return true;
  }

  function focusedRoot() {
    const scope = scopes()[clampedSelected()];
    return scope !== null && typeof scope === "object" ? scope.root : undefined;
  }

  // The read the `a` press starts. It is asked at most once per open unless
  // it failed, a failure is painted as one line over the registered rows, and a
  // hostile reader — one that throws on the way in, rejects, or answers no list —
  // reaches that same line instead of breaking the step.
  function startAllRead(root) {
    allState = "reading";
    allError = undefined;
    allRoot = root;
    let pending: unknown;
    try {
      pending = loadAllScopes();
    } catch (error) {
      failAllRead(error);
      return;
    }
    Promise.resolve(pending).then(
      (answer) => {
        if (completed || disposed) return;
        if (!Array.isArray(answer)) {
          failAllRead(undefined);
          return;
        }
        lists.all = orderScopes(answer.slice());
        allState = "ready";
        allError = undefined;
        // The press asked for the wider list, so the answer IS the switch.
        if (active === "registered") {
          active = "all";
          focusRoot(allRoot);
        }
        allRoot = undefined;
        repaint();
      },
      (error) => {
        if (completed || disposed) return;
        failAllRead(error);
      },
    );
  }

  function failAllRead(error) {
    allState = "failed";
    const message =
      error === undefined
        ? "the read answered no list"
        : error instanceof Error
          ? error.message
          : String(error);
    allError = `${ALL_READ_FAILED}: ${message}`;
    allRoot = undefined;
    repaint();
  }

  function setHover(index) {
    if (hovered === index) return false;
    hovered = index;
    return true;
  }

  function cardHeight() {
    let available = rowsAvailable;
    if (typeof available === "function") {
      try {
        available = available();
      } catch {
        return 0;
      }
    }
    const value = Number(available);
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(MAX_CARD_HEIGHT, Math.floor(value)));
  }

  function clipPlain(text, room) {
    const value = sanitize(text);
    if (room <= 0) return "";
    if (measure(helpers, value) <= room) return value;
    try {
      if (typeof helpers.truncateToWidth === "function") {
        const cut = helpers.truncateToWidth(value, room, "…");
        if (typeof cut === "string") return cut;
      }
    } catch {
      // Fall through to the plain codepoint slice.
    }
    const chars = [...value];
    return chars.length <= room ? value : `${chars.slice(0, Math.max(0, room - 1)).join("")}…`;
  }

  function padPlain(text, width) {
    return text + " ".repeat(Math.max(0, width - measure(helpers, text)));
  }

  // One row of the card's body, framed with the same chrome `cardLine` draws.
  function frameRow(paintedContent) {
    const side = paint(theme, FRAME_ROLE, FRAME_SIDE);
    return `${side} ${paintedContent} ${side}`;
  }

  function scopeRow(index, focusedIndex, inner) {
    const scope = scopes()[index] || {};
    const focused = index === focusedIndex;
    const marker = focused ? "▸ " : "  ";
    const changed = Number(scope.detail?.changedFiles);
    const countText = Number.isFinite(changed) && changed > 0 ? countCell(changed) : "";
    const countWidth = countText === "" ? 0 : measure(helpers, countText);
    const showCount = countWidth > 0 && inner > MARKER_WIDTH + countWidth + 1;
    const room = Math.max(0, inner - MARKER_WIDTH - (showCount ? countWidth + 1 : 0));
    const shownLabel = clipPlain(scope.label !== undefined ? scope.label : scope.root, room);
    const labelWidth = measure(helpers, shownLabel);
    const gap = Math.max(
      showCount ? 1 : 0,
      inner - MARKER_WIDTH - labelWidth - (showCount ? countWidth : 0),
    );
    const shownCount = showCount ? countText : "";
    if (focused)
      return frameRow(
        highlight(theme, `${marker}${shownLabel}${" ".repeat(gap)}${shownCount}`, true),
      );
    const paintedMarker = paint(theme, KEY_ROLE, marker);
    const paintedLabel = index === hovered ? key(theme, shownLabel) : value(theme, shownLabel);
    const paintedCount = showCount ? paint(theme, KEY_ROLE, countText) : "";
    return frameRow(`${paintedMarker}${paintedLabel}${" ".repeat(gap)}${paintedCount}`);
  }

  function indicatorRow(width, text) {
    return cardLine(text, TONE, theme, width, metrics, "muted");
  }

  function scopeRows(width, inner, bodyRows, hits) {
    const rows = scopes();
    const lines = [];
    if (rows.length === 0) {
      if (bodyRows > 0)
        lines.push(frameRow(label(theme, padPlain(clipPlain(EMPTY_TEXT, inner), inner))));
    } else if (bodyRows > 0) {
      const focused = clampedSelected();
      const costs = rows.map(() => 1);
      let window = scrollWindow(costs, { budget: bodyRows, index: focused });
      // Indicators cost two rows; reserve them only when there is something to
      // point at AND enough body left for them to be honest.
      if ((window.above || window.below) && bodyRows >= 4) {
        window = scrollWindow(costs, { budget: bodyRows - 2, index: focused });
      }
      if (window.above && lines.length < bodyRows) {
        lines.push(indicatorRow(width, `  ↑ ${window.start} more`));
      }
      for (let index = window.start; index < window.end; index += 1) {
        hits.push({ y: BODY_TOP + lines.length, index });
        lines.push(scopeRow(index, focused, inner));
      }
      if (window.below && lines.length < bodyRows) {
        lines.push(indicatorRow(width, `  ↓ ${rows.length - window.end} more`));
      }
    }
    while (lines.length < bodyRows) lines.push(cardLine("", TONE, theme, width, metrics));
    return lines.slice(0, bodyRows);
  }

  // The focused scope's data directly above the footer. An empty row keeps
  // the card's geometry stable when nothing was measured.
  function detailRow(width) {
    const scope = scopes()[clampedSelected()];
    const detail = scope?.detail;
    const text = detail === undefined ? "" : scopeDetailLine(detail, now);
    if (text === "") return cardLine("", TONE, theme, width, metrics);
    return cardLine(sanitize(text), TONE, theme, width, metrics, "muted");
  }

  // The legend gains the toggle only when there IS a second list to read, and
  // its words name the destination. Same shape as every other entry: the key, then
  // its description, one row, one option per key. While the on-demand read runs it
  // says so instead of pretending the key did nothing.
  function footerEntries() {
    if (loadAllScopes === null) return FOOTER_ENTRIES;
    const entries = FOOTER_ENTRIES.slice();
    const destination = active === "all" ? "registered" : "all";
    const text =
      allState === "reading"
        ? `${LIST_TOGGLE} reading ${destination} \u2026`
        : `${LIST_TOGGLE} ${destination}`;
    entries.splice(1, 0, {
      key: LIST_TOGGLE,
      text,
      short: text,
      priority: TOGGLE_PRIORITY,
    });
    return entries;
  }

  // The failure line, or undefined while there is nothing to name. It is taken
  // out of the body, so the frame never grows and the registered rows above it
  // stay exactly where the failure left them.
  function allFailureLine() {
    return allState === "failed" && typeof allError === "string" ? allError : undefined;
  }

  function footerRow(inner) {
    const legend = legendRow(theme, footerEntries(), inner, (text) => measure(helpers, text));
    // The legend is already painted and already fits `inner`; the padding only
    // fills the frame, and the host helpers measure it ANSI-aware.
    return frameRow(padPlain(legend, inner));
  }

  function metricsWidth(text) {
    return measure(helpers, text);
  }

  // The measurement seam the substrate takes: the same injected helpers the rows
  // are measured with, so a paint and a clip can never disagree.
  const metrics = {
    visibleWidth: (text) => metricsWidth(text),
    truncateToWidth(text, width, ellipsis) {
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
    wrapTextWithAnsi(text, width) {
      try {
        if (typeof helpers.wrapTextWithAnsi === "function") {
          const rows = helpers.wrapTextWithAnsi(text, width);
          if (Array.isArray(rows)) return rows;
        }
      } catch {
        // Fall through to the plain codepoint split.
      }
      const chars = [...String(text)];
      const rows = [];
      for (let at = 0; at < chars.length; at += Math.max(1, width))
        rows.push(chars.slice(at, at + Math.max(1, width)).join(""));
      return rows.length > 0 ? rows : [""];
    },
  };

  function render(width) {
    const w = Number.isFinite(Number(width)) ? Math.floor(Number(width)) : 0;
    if (w <= 0) {
      pointerFrame = undefined;
      return [];
    }
    const height = cardHeight();
    if (height <= 0) {
      pointerFrame = undefined;
      return [];
    }
    if (w < MIN_WIDTH || height < MIN_CARD_HEIGHT) {
      pointerFrame = undefined;
      return [padPlain(clipPlain(`${TITLE} — enlarge the terminal`, w), w)];
    }
    const inner = cardInnerWidth(w);
    const bodyRows = height - CHROME_ROWS;
    const failure = allFailureLine();
    const rowsForList = failure === undefined ? bodyRows : Math.max(0, bodyRows - 1);
    const hits = [];
    const body = scopeRows(w, inner, rowsForList, hits);
    const lines = [
      cardTop(CARD, theme, w, undefined, metrics),
      cardLine("", TONE, theme, w, metrics),
      ...body,
      ...(failure === undefined
        ? []
        : [cardLine(sanitize(failure), TONE, theme, w, metrics, "error")]),
      detailRow(w),
      footerRow(inner),
      cardBottom(TONE, theme, w, undefined, metrics),
    ];
    pointerFrame =
      completed || disposed
        ? undefined
        : {
            width: w,
            height: lines.length,
            bodyTop: BODY_TOP,
            bodyRows: body.length,
            hits,
          };
    return lines;
  }

  function keyMatches(data, names) {
    for (const name of names) {
      try {
        if (typeof helpers.matchesKey === "function" && helpers.matchesKey(data, name)) return true;
      } catch {
        // A throwing matcher never matches; the string fallback decides below.
      }
    }
    const text = typeof data === "string" ? data : (data && (data.name || data.key)) || "";
    return names.some((name) => text === name || (text === "\n" && name === "enter"));
  }

  function isRelease(data) {
    try {
      return typeof helpers.isKeyRelease === "function" && helpers.isKeyRelease(data) === true;
    } catch {
      return false;
    }
  }

  function finish(action) {
    if (completed || disposed) return;
    const scope = action === "select" ? scopes()[clampedSelected()] : undefined;
    if (action === "select" && !scope) return;
    completed = true;
    pointerFrame = undefined;
    hovered = undefined;
    if (scope === undefined) {
      repaint();
      if (onClose !== null) onClose();
      return;
    }
    repaint();
    // A throwing handoff must not leave a completed step with dead input.
    try {
      if (onSelect !== null) onSelect(scope);
    } catch (error) {
      if (onClose !== null) onClose();
      throw error;
    }
  }

  function handleInput(data) {
    if (completed || disposed || isRelease(data)) return;
    pointerFrame = undefined;
    hovered = undefined;
    // A bare line feed is both ctrl+j and, on non-Kitty terminals, a synonym for
    // enter: the move keys are checked first so ctrl+j moves instead of choosing.
    if (keyMatches(data, ["down", "ctrl+j"])) {
      if (moveSelection(1)) repaint();
      return;
    }
    if (keyMatches(data, ["up", "ctrl+k"])) {
      if (moveSelection(-1)) repaint();
      return;
    }
    // The list toggle sits with the other navigation keys; a plain letter is
    // free here because the step has no query to type into.
    if (keyMatches(data, [LIST_TOGGLE])) {
      if (toggleList()) repaint();
      return;
    }
    if (keyMatches(data, ["escape", "ctrl+c"])) {
      finish("close");
      return;
    }
    if (keyMatches(data, ["enter", "return"])) finish("select");
  }

  // Mouse events are local to the last painted card, including its borders.
  function handleMouse(event) {
    if (completed || disposed || event === null || typeof event !== "object") return undefined;
    const moving = event.type === "move" && event.button === "none";
    const frame = pointerFrame;
    if (!frame || event.width !== frame.width || event.height !== frame.height) {
      pointerFrame = undefined;
      const changed = setHover(undefined);
      if (changed) repaint();
      return changed && moving ? { handled: true, render: true } : undefined;
    }
    const inside =
      event.x >= 2 && event.x < frame.width - 2 && event.y >= 0 && event.y < frame.height;
    const inBody = inside && event.y >= frame.bodyTop && event.y < frame.bodyTop + frame.bodyRows;
    const hit = inBody ? frame.hits.find((candidate) => candidate.y === event.y) : undefined;
    if (moving) {
      const changed = setHover(hit === undefined ? undefined : hit.index);
      if (changed) repaint();
      return { handled: true, render: changed };
    }
    if (event.type === "wheel" && event.wheelDelta) {
      if (!inside) return undefined;
      const changed = moveSelection(Math.sign(Number(event.wheelDelta)));
      const hoverChanged = setHover(undefined);
      if (changed || hoverChanged) {
        pointerFrame = undefined;
        repaint();
      }
      return { handled: true, render: changed || hoverChanged };
    }
    if (event.button !== "left" || hit === undefined) return undefined;
    if (event.type === "press") return { handled: true, render: false };
    if (event.type !== "click") return undefined;
    selected = hit.index;
    finish("select");
    return { handled: true, render: true };
  }

  function invalidate() {
    pointerFrame = undefined;
    hovered = undefined;
  }

  function dispose() {
    disposed = true;
    pointerFrame = undefined;
    hovered = undefined;
  }

  return { render, handleInput, handleMouse, invalidate, dispose };
}

export { createFilesScopeView, FOOTER_ENTRIES };
