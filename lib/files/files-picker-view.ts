// @ts-nocheck
// Vendored from pi-odd-workspace lib/files panel modules (upstream tsconfig strict:false).
// The file picker overlay `/files` opens on one checkout. It is a COMPOSITION, never a
// second copy of the rules it paints:
//
//   - the listing, its change state and its ages come from `lib/files/files-index.ts`
//     through the injected `loadEntries` / `loadPreview` seams;
//   - the three orders, their foldable trees and the per-order fold state come from
//     `lib/files/files-orders.ts`: this view only owns the fold SETS and hands them in;
//   - the preview pane, its own box, the `line/total` position, the gutter and the
//     ANSI-aware wrap come from `lib/files/files-preview.ts`: this view paints the
//     cells it returns and never builds one itself;
//   - the frame, the tones and the row chrome come from `lib/cards/shell-card.ts`, the
//     key/label vocabulary from `lib/shared/tui-paint.ts`, and the measurement and the
//     list window from `lib/shared/view-layout.ts`.
//
// PAINT LAST: every row is composed, clipped and padded as PLAIN text and only then
// painted in its roles, so the injected helpers never measure an escape sequence this
// repo composed. The four pieces of state a key changes — the query, the order, the
// per-order folds and the Tab selection — are the picker's own; everything else is read
// from the modules above. The geometry is computed once per render and both the paint
// and the hit map read it.
//
// The body has an info row between the search row and the list, the preview box riding
// that row and closing on the list's last row, a rule under the body and a mark bar
// painted in a theme role. The cursor takes EVERY row: a group row refuses mark, insert
// and open instead.
//
// Both trees open folded, with a `▾`/`▸` chevron in the marker column; an order change
// replaces that order's fold set with `foldsFor`, so only the highlighted file's own
// groups are open; group rows paint in the grey role; the flat order is `files`, where
// neither fold key is named or has any effect.
//
// The listing path rides the panel's own title at the left, elided from its own left so
// the tail identifying the checkout survives, and `esc` keeps the far-right corner
// alone. Every row of a tree order takes the cursor while `tab` stays inert there, and
// `shift+space` is one toggle over every group with the cursor left on the group that
// held the file.
//
// `enter` inserts alone on a file row; on a group row it sends the Tab selection alone —
// a group's own path is never inserted — so with no mark it sends nothing and the panel
// stays open. Folding belongs to `space`, `shift+space` and the click only, which is what
// the footer's `enter insert` says.
//
// A SECOND focus exists. `→` moves it into the focused file's preview and lands it on a
// LINE; there `↑`/`↓` move that line focus, `tab` chooses a fragment and asks for its
// comment, and typing edits that draft — every list binding, the query included, is
// inert in that focus. The fragments, their comments and the whole-file comment are
// EPHEMERAL state of this closure: they paint a mark in the list, in `FRAGMENT_MARK_ROLE`,
// and the pane's own margin and comment rows through `lib/files/files-preview.ts`, and
// they leave only through the send payload. That send is ONE object — `{ paths, notes }` —
// where `paths` is the file set plus every path that holds a note, and `notes` lists the
// fragments and comments in that same order; a send with no note carries an empty list,
// which is what keeps the plain `@path @path` insertion.
//
// The preview focus answers the STORED fragment. `tab` inside one ASKS once before it
// deletes it — the pane names the fragment and the footer offers `enter delete` and
// `esc cancel` — so its legend reads `tab deselect` there and `tab select` everywhere
// else. `c` edits the comment that fragment carries, seeded with it, and a comment that
// trims to nothing is refused. While the end line of a new range is chosen the line focus
// never enters a stored fragment, and a range that would cross one is never stored, so no
// fragment is ever created inside, on top of or across another.
//
// A comment paints as a BLOCK. The pane hands this view a body wrapped inside a rounded
// box in the theme's light border role, its cells marked `italic`; the view paints that
// style onto the whole cell before the role (so the role's reset cannot cut it) through
// the guarded theme's `italic`, and a theme that cannot do it leaves the comment's plain
// text — never a broken row. The draft refuses the character past the comment cap, and
// the same cap is what a stored comment holds, so typing, painting and the send can never
// disagree about its length.
//
// The footer names its keys in the order the reader walks them: navigation first with
// `→ preview` second, because the preview is the other place the focus goes, then the
// keys that change what the list SHOWS, then the keys that act on a row, then the send
// and the exit. `enter insert` is named only while the send would carry something,
// because `enter` pastes the selection alone and never the file that merely holds the
// focus. The info row's parenthesis counts the FILES the send carries — wholly marked or
// holding at least one fragment, once each — while the `· N notes` suffix keeps counting
// fragments and comments. `tab` on a fragments-only row ASKS before every fragment it
// holds goes, in the same one-row legend style as the preview's own confirmation and
// painted in the same confirm row, and `esc` keeps every fragment with its comment; a
// wholly selected row still deselects at once. `c comment` is named in the preview footer
// only with the focus inside a stored fragment, the one place the key opens that comment.
//
// The shapes it consumes: `loadEntries()` resolves `{ ok: true, entries } | { ok: false,
// message }` with entries already changed-first; `loadPreview(path)` resolves one
// `lib/files/files-index.ts` preview object; `loadAddedRanges(path)` resolves the
// `{ ok: true, ranges } | { ok: false }` answer `createAddedLineRanges` gives for the
// lines the comparison added; `buildRows(entries, { order, folded, query })` answers the
// rows; `previewRows(preview, { width, height, scroll, highlight, languageForPath, path,
// metrics, addedRanges, fragments, focus, draftComment })` answers exact-width cells.
//
// Nothing here reads a file, spawns a process, paints a card into the transcript or
// decides which overlay the session is in: the wiring resolves the scope, reads the
// listing, formats the inserted references and stops the terminal for the editor. This
// module answers keys, hits and rows.
// biome-ignore-all lint/suspicious/noControlCharactersInRegex: sanitizes terminal escape and control characters

import { CARD_GLYPH, CARD_TONE, cardBottom, cardInnerWidth, cardTop } from "../cards/shell-card.ts";
import {
  key as keyText,
  label,
  legendRow,
  paint,
  highlight as paintFocused,
  value,
} from "../shared/tui-paint.ts";
import { measure, scrollWindow } from "../shared/view-layout.ts";
import { formatAge } from "./files-index.ts";
import {
  buildRows,
  everyGroupFolded,
  foldsFor,
  holderGroup,
  holderKeys,
  nextOrder,
  ORDERS,
  toggleEveryFold,
  toggleFold,
} from "./files-orders.ts";
import { FRAGMENT_MARK_ROLE, previewRows } from "./files-preview.ts";

const TITLE = "Files";
// The tone every informational card uses; its frame role is the theme's plain
// `border` (lib/cards/shell-card.ts FRAME_ROLE), which is why the side cells and the
// pane rule below are painted with that one role.
const TONE = CARD_TONE.INFO;
const FRAME_ROLE = "border";
const FRAME_SIDE = "\u2502"; // │
const PANE_RULE = "\u2502"; // │
// The ` │ ` between the two panes: one blank cell, the rule, one blank cell.
const PANE_RULE_COLUMNS = 3;
// The list pane's share of the card content width and its cap, so longer
// names and paths fit while the preview keeps the rest.
const LIST_SHARE = 0.45;
const LIST_MAX_WIDTH = 64;
// The card takes the room the terminal offers instead of a short fixed card.
const HEIGHT_RATIO = 0.85;
// The rows the card spends on chrome: the top rule, the search row, the info row
// the footer and the bottom rule. The rule that closes the body under both
// columns is counted apart, so the body keeps its own row budget.
const CHROME_ROWS = 5;
// The columns `cardTop` spends around a heading: the corner, the lead, the space
// before the filling rule, the space after it and the far corner. The ` esc ` hint
// costs five more and the heading's own ` · ` separator three.
const TOP_CHROME_COLUMNS = 5;
const CLOSE_HINT = "esc";
const HINT_COLUMNS = CLOSE_HINT.length + 2;
const TITLE_SEPARATOR_COLUMNS = 3;
// The fewest columns a left-elided path is worth painting beside the title.
const MIN_DETAIL_COLUMNS = 4;
const BODY_RULE_ROWS = 1;
const MIN_CARD_HEIGHT = CHROME_ROWS + 1;
const MIN_WIDTH = 20;
// 0-based row of the first body row: the top rule, the search row and the info row.
const BODY_TOP = 3;
// The row the info row paints, which is also where the preview's box top border
// and the unboxed fallback's position row ride.
const INFO_TOP = BODY_TOP - 1;
// The rule that closes the body under both columns, on its own row.
const BODY_RULE = "\u2500"; // ─
// The cursor cell, the Tab selection cell and the space before the name. It is
// the same in every row state, so marking a row never moves it.
const MARKER_WIDTH = 3;
const CURSOR_MARK = "\u25b8"; // ▸
const SELECTION_MARK = "\u258f"; // ▏
// The fold state a group row shows, in the marker column's Tab cell — the one
// cell a group row never fills, because a group is never marked. The column
// keeps its three cells, so a group name and a file name start in the same one.
const GROUP_EXPANDED_MARK = "\u25be"; // ▾
const GROUP_COLLAPSED_MARK = "\u25b8"; // ▸
// The flat order's id: the listing without groups, so `space` has nothing to
// fold there and the footer never names it.
const FLAT_ORDER = ORDERS[0];
// One level of the `tree` order's nesting.
const GROUP_INDENT = 2;
const SEARCH_PROMPT = "\u203a"; // ›
const SEARCH_PLACEHOLDER = "Search";
// The row a pending or absent body paints, so the card never claims a listing it
// does not have.
const LOADING_FILES = "Loading files \u2026";
const LOADING_PREVIEW = "Loading preview \u2026";
const NO_FILES = "No files in this repository.";
const UNTRACKED_BADGE = "U";
const MODIFIED_BADGE = "M";
const ADDED_BADGE = "A";
// The title's ahead field — the scope step's own glyph, and the separator the
// card's heading uses between its name and its detail.
const AHEAD_MARK = "\u2191";
const DETAIL_SEPARATOR = " \u00b7 ";
// The whole vocabulary — the listing's states map to exactly these letters,
// and an unknown state still reads as a change instead of vanishing silently.
const BADGES = Object.freeze({
  added: ADDED_BADGE,
  modified: MODIFIED_BADGE,
  new: UNTRACKED_BADGE,
});
// A group row is a row the cursor rests on and it holds no file, so the preview
// keeps its box and says so — in the one notice shape a preview with no
// numbered lines uses — instead of claiming a `line/total` position or blanking the pane.
const NO_FILE_SELECTED = "No file selected.";

// A preview that has not landed yet paints as the same notice shape:
// one message, no line number and no `line/total` position to claim.
const PENDING_PREVIEW = Object.freeze({ kind: "binary", message: LOADING_PREVIEW });
// The same shape for a row that holds no file at all.
const NO_FILE_PREVIEW = Object.freeze({ kind: "binary", message: NO_FILE_SELECTED });
// A file `added` or `new` against the comparison is added whole, so every line
// of it is a band and no diff is read for it. The `null` count means `to the end
// of the file`.
const WHOLE_FILE_RANGES = Object.freeze([Object.freeze({ start: 1, count: null })]);
// The states that are added whole.
const ADDED_STATES = Object.freeze(["added", "new"]);

// The footer: ONE option per key even when several work. `ctrl+c` closes and
// `ctrl+shift+j`/`ctrl+shift+k` scroll, `home`/`end` jump and `ctrl+home`/
// `ctrl+end` reach the preview's edges, but no key hint names them.
//
// The `tab` token states the action it has on the focused row, and the
// `ctrl+n` note key is named only while a fully selected file holds the focus, so
// both are resolved per paint from the constants below instead of living in the
// static legend.
const TAB_SELECT_ENTRY = Object.freeze({
  key: "⇄",
  text: "⇄ altern select",
  short: "⇄ select",
  priority: 80,
});
const TAB_DESELECT_ENTRY = Object.freeze({
  key: "⇄",
  text: "⇄ altern deselect",
  short: "⇄ deselect",
  priority: 80,
});
const CTRL_N_ENTRY = Object.freeze({
  key: "ctrl+n",
  text: "ctrl+n note",
  short: "ctrl+n",
  priority: 55,
});
const ENTER_INSERT_ENTRY = Object.freeze({
  key: "enter",
  text: "enter insert",
  short: "enter",
  priority: 95,
});
// The legend's order is the reader's route through the panel
// — navigation first, with `→ preview` second because it is the other place the focus
// can go, then the keys that change what the list SHOWS, then the keys that act on a
// row, then the send and the exit. Display order is what `legendRow` paints; the
// priorities are only what a narrow card drops first, lowest first.
const FOOTER_ENTRIES = Object.freeze([
  { key: "\u2191/\u2193", text: "\u2191/\u2193 move", short: "\u2191/\u2193", priority: 90 },
  { key: "\u2192", text: "\u2192 preview", short: "\u2192", priority: 70 },
  { key: "ctrl+j/k", text: "ctrl+j/k scroll", short: "ctrl+j/k", priority: 30 },
  { key: "ctrl+o", text: "ctrl+o order", short: "ctrl+o", priority: 45 },
  { key: "ctrl+u", text: "ctrl+u clear", short: "ctrl+u", priority: 40 },
  TAB_SELECT_ENTRY,
  CTRL_N_ENTRY,
  { key: "ctrl+e", text: "ctrl+e edit", short: "ctrl+e", priority: 60 },
  ENTER_INSERT_ENTRY,
  { key: "esc", text: "esc close", short: "esc", priority: 100 },
]);

// The two fold keys a TREE order adds, spliced in after `ctrl+o order`. The flat
// `files` order paints no group, so it names neither.
const SPACE_FOLD_ENTRY = Object.freeze({
  key: "space",
  text: "space fold",
  short: "space",
  priority: 50,
});
// The shift+space entry states the action the key would perform now, so the
// legend answers "what happens if I press it" instead of repeating the chord.
const SHIFT_EXPAND_ENTRY = Object.freeze({
  key: "shift+space",
  text: "shift+space expand all",
  short: "shift+space",
  priority: 35,
});
const SHIFT_COLLAPSE_ENTRY = Object.freeze({
  key: "shift+space",
  text: "shift+space collapse all",
  short: "shift+space",
  priority: 35,
});
// The legend position the fold keys occupy: after move, preview, scroll and order —
// beside `ctrl+o order`, because a fold changes what the list shows just as the order
// does.
const FOLD_FOOTER_AT = 4;
// A tree legend: the list's own entries with the two fold keys spliced in at
// `FOLD_FOOTER_AT`. The `tab` and `ctrl+n` entries are resolved per paint, so
// the tree legend is composed from that list.
function treeLegend(list, shiftEntry) {
  return Object.freeze([
    ...list.slice(0, FOLD_FOOTER_AT),
    SPACE_FOLD_ENTRY,
    shiftEntry,
    ...list.slice(FOLD_FOOTER_AT),
  ]);
}

// The PREVIEW focus has its own bindings and none of the list's, so its legend
// names only what those keys do there: `esc back` pops one level, and the comment
// being typed swaps the whole legend for the save and its cancel — the only state
// where `enter` does anything in this focus.
//
// The `tab` token states the action it has from the line focus — `deselect`
// inside a stored fragment, `select` anywhere else — and the confirmation that asks
// before that fragment goes swaps the legend for `enter delete` and `esc cancel`, so
// the reader never has to guess which of the two a key means now.
const PREVIEW_MOVE_ENTRY = Object.freeze({
  key: "\u2191/\u2193",
  text: "\u2191/\u2193 line",
  short: "\u2191/\u2193",
  priority: 90,
});
const PREVIEW_TAB_SELECT_ENTRY = Object.freeze({
  key: "⇄",
  text: "⇄ altern select",
  short: "⇄ select",
  priority: 80,
});
const PREVIEW_TAB_DESELECT_ENTRY = Object.freeze({
  key: "⇄",
  text: "⇄ altern deselect",
  short: "⇄ deselect",
  priority: 80,
});
// `c` opens the comment of the fragment the line focus rests
// in, so it is named only while that focus IS inside a stored fragment — outside one,
// and outside a draft, the key does nothing at all.
const PREVIEW_COMMENT_ENTRY = Object.freeze({
  key: "c",
  text: "c comment",
  short: "c",
  priority: 85,
});
const PREVIEW_BACK_ENTRY = Object.freeze({
  key: "esc",
  text: "esc back",
  short: "esc",
  priority: 100,
});
const PREVIEW_LEGEND = Object.freeze([
  PREVIEW_MOVE_ENTRY,
  PREVIEW_TAB_SELECT_ENTRY,
  PREVIEW_BACK_ENTRY,
]);
const PREVIEW_DESELECT_LEGEND = Object.freeze([
  PREVIEW_MOVE_ENTRY,
  PREVIEW_TAB_DESELECT_ENTRY,
  PREVIEW_COMMENT_ENTRY,
  PREVIEW_BACK_ENTRY,
]);
const PREVIEW_DRAFT_LEGEND = Object.freeze([
  { key: "enter", text: "enter save", short: "enter", priority: 95 },
  { key: "esc", text: "esc cancel", short: "esc", priority: 100 },
]);
const PREVIEW_DELETE_LEGEND = Object.freeze([
  { key: "enter", text: "enter delete", short: "enter", priority: 95 },
  { key: "esc", text: "esc cancel", short: "esc", priority: 100 },
]);
// The question a fragments-only list row asks in the same
// one-row style, answered by the same two keys.
const LIST_DROP_LEGEND = Object.freeze([
  { key: "enter", text: "enter deselect", short: "enter", priority: 95 },
  { key: "esc", text: "esc cancel", short: "esc", priority: 100 },
]);

// The most characters a fragment's comment can hold. The draft refuses the one
// past it and a stored comment is clipped to the same cap, so the pane and the send
// can never disagree about how long a comment is.
const COMMENT_MAX_LENGTH = 600;
// The key names a hostile terminal hands over as a raw sequence, spelled the way
// this view names them, so every binding works with no `matchesKey` in reach.
const KEY_SEQUENCES = Object.freeze({
  "\r": "enter",
  "\n": "ctrl+j",
  "\t": "tab",
  "\x1b": "escape",
  "\x7f": "backspace",
  "\b": "backspace",
  "\x03": "ctrl+c",
  "\x05": "ctrl+e",
  "\x0f": "ctrl+o",
  "\x0e": "ctrl+n",
  "\x15": "ctrl+u",
  "\x0b": "ctrl+k",
  " ": "space",
  "\x1b[A": "up",
  "\x1b[B": "down",
  // The two horizontal arrows, in the shapes a terminal delivers them.
  "\x1b[C": "right",
  "\x1bOC": "right",
  "\x1b[D": "left",
  "\x1bOD": "left",
  "\x1b[H": "home",
  "\x1bOH": "home",
  "\x1b[1~": "home",
  "\x1b[7~": "home",
  "\x1b[F": "end",
  "\x1bOF": "end",
  "\x1b[4~": "end",
  "\x1b[8~": "end",
  "\x1b[1;5H": "ctrl+home",
  "\x1b[7;5~": "ctrl+home",
  "\x1b[1;5F": "ctrl+end",
  "\x1b[8;5~": "ctrl+end",
  // The page moves are compatibility bindings the footer never names, like home/end.
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[106;6u": "ctrl+shift+j",
  "\x1b[107;6u": "ctrl+shift+k",
  "\x1b[106;5u": "ctrl+j",
  "\x1b[107;5u": "ctrl+k",
  // `shift+space`, in the two shapes a terminal actually delivers: Kitty CSI-u
  // (codepoint 32, modifier value 2 = shift) and xterm modifyOtherKeys. The host's
  // own `matchesKey(data, 'shift+space')` accepts both; a legacy terminal cannot
  // tell the chord from a plain space, so it stays the `space fold` key there.
  "\x1b[32;2u": "shift+space",
  "\x1b[27;2;32~": "shift+space",
});

// The card substrate and the palette both call the injected theme directly, and
// only the palette guards a throwing one. The view wraps it once here, so a
// missing, partial or hostile theme leaves the text plain instead of breaking a
// render — the same guarantee `lib/shared/tui-paint.ts` gives on its own. `italic` is the
// one style the palette has no helper for and a comment's body needs: a theme
// that cannot do it answers the plain text, so the row keeps its role and its width.
function guardedTheme(theme) {
  const source = theme !== null && typeof theme === "object" ? theme : {};
  const call = (name, role, text) => {
    try {
      if (typeof source[name] === "function") {
        const painted =
          name === "bold" || name === "italic" ? source[name](text) : source[name](role, text);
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
    italic: (text) => call("italic", undefined, text),
  };
}

// The sanitizer a terminal value passes before it is measured: no escape
// sequence and no control character reaches a painted row, so a path or a query
// can never move the cursor or break the frame.
function sanitize(value) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  return text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// One sentence a panel can paint, with exactly one full stop — the same rule
// lib/files/files-index.ts uses for the messages it hands this view.
function sentence(text) {
  const trimmed = String(text === undefined || text === null ? "" : text).trim();
  if (trimmed.length === 0) return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

// One single Basic-Multilingual-Plane printable character: a paste is never a
// keystroke, so it never lands in the query.
function isSinglePrintable(data) {
  if (typeof data !== "string" || data.length !== 1) return false;
  const code = data.charCodeAt(0);
  return code >= 0x20 && code !== 0x7f;
}

/** The checkout the wiring browsed: its path and what it already measured of it. */
interface ScopeInfo {
  root?: string;
  detail?: { comparison?: string; ahead?: number };
}

/** The seams, readers and callbacks the wiring injects into the picker; each is the host's or the extension's own. */
interface FilesPickerOptions {
  theme?: unknown;
  helpers?: Record<string, unknown>;
  rowsAvailable?: number | (() => number);
  scope?: ScopeInfo;
  cwd?: string;
  loadEntries?: () => unknown;
  loadPreview?: (relativePath: string) => unknown;
  loadAddedRanges?: (relativePath: string) => unknown;
  highlight?: (code: string, language: string) => string[];
  languageForPath?: (path: string) => string | undefined;
  now?: number;
  onInsert?: (payload: unknown) => void;
  onOpen?: (path: string) => void;
  onClose?: () => void;
  requestRender?: () => void;
}

/**
 * Mount the file picker.
 *
 * @param {object} options
 * @param {object} [options.theme] the host theme; a missing or hostile one leaves text plain.
 * @param {object} [options.helpers] `visibleWidth`/`truncateToWidth`/`wrapTextWithAnsi`/`matchesKey`/`isKeyRelease`, injected.
 * @param {number|Function} [options.rowsAvailable] the terminal rows the host offers, or a reader for them.
 * @param {{root: string, kind: 'main'|'worktree', label: string}} [options.scope] the checkout being listed; its `root` rides the title at the left.
 * @param {string} [options.cwd] the session cwd; the picker emits relative paths, so it only documents the scope.
 * @param {Function} options.loadEntries `() -> Promise<{ok: true, entries} | {ok: false, message}>` (lib/files/files-index.ts).
 * @param {Function} options.loadPreview `(relativePath) -> Promise<preview>` (lib/files/files-index.ts shape).
 * @param {Function} [options.loadAddedRanges] `(relativePath) -> Promise<{ok: true, ranges} | {ok: false}>`:
 *   the lines the file adds against the scope's comparison (lib/files/files-index.ts `createAddedLineRanges`).
 * @param {Function} [options.highlight] `(code, language) -> string[]` (the host's `highlightCode`).
 * @param {Function} [options.languageForPath] `(path) -> string|undefined` (the host's `getLanguageFromPath`).
 * @param {number} [options.now] the clock a row age falls back to; defaults to `Date.now()`, read once.
 * @param {Function} [options.onInsert] called with `{ paths, notes }` (C-C): the chosen
 *   relative paths in list order, and the fragments and comments they carry.
 * @param {Function} [options.onOpen] called with the highlighted relative path for `ctrl+e`.
 * @param {Function} [options.onClose] called to settle the overlay.
 * @param {Function} [options.requestRender] called when a key or mouse event changed what is painted.
 * @returns {{render: Function, handleInput: Function, handleMouse: Function, invalidate: Function, dispose: Function}}
 */
function createFilesPickerView(options = {}) {
  const opts: FilesPickerOptions = options !== null && typeof options === "object" ? options : {};
  const theme = guardedTheme(opts.theme);
  const helpers: Record<string, unknown> =
    opts.helpers !== null && typeof opts.helpers === "object" ? opts.helpers : {};
  const rowsAvailable = opts.rowsAvailable;
  const scope: ScopeInfo = opts.scope !== null && typeof opts.scope === "object" ? opts.scope : {};
  const loadEntries = typeof opts.loadEntries === "function" ? opts.loadEntries : null;
  const loadPreview = typeof opts.loadPreview === "function" ? opts.loadPreview : null;
  const loadAddedRanges = typeof opts.loadAddedRanges === "function" ? opts.loadAddedRanges : null;
  const highlighter = typeof opts.highlight === "function" ? opts.highlight : undefined;
  const languageForPath =
    typeof opts.languageForPath === "function" ? opts.languageForPath : undefined;
  const onInsert = typeof opts.onInsert === "function" ? opts.onInsert : null;
  const onOpen = typeof opts.onOpen === "function" ? opts.onOpen : null;
  const onClose = typeof opts.onClose === "function" ? opts.onClose : null;
  const requestRender = typeof opts.requestRender === "function" ? opts.requestRender : null;
  // The ages are computed once when the panel opens and never refreshed live.
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const titleHeadWidth = measure(helpers, `${CARD_GLYPH} ${TITLE}`);

  let query = "";
  let order = ORDERS[0];
  let selected = 0;
  let previewScroll = 0;
  let previewScrollLimit = 0;
  // The rows one page move crosses: the body rows the last paint showed, so a page
  // is exactly what the reader can see.
  let pageRows = 1;
  let hovered: unknown;
  let pointerFrame: unknown;
  let entries = [];
  let loaded = false;
  let listingError: unknown;
  const foldedByOrder = new Map();
  // Tab multi-select: the paths, in the order the reader marked them.
  const selection = new Set();
  // The SECOND focus — where the keys act, the 1-based line the preview
  // focus rests on, the range being chosen there and the comment being typed for it.
  // They live in this closure and nowhere else, so closing the panel drops them.
  let focus = "list";
  let lineFocus = 1;
  // Whether the pane follows the line focus — set by a line move or by entering
  // the focus, and dropped the moment the reader scrolls the pane themselves, so the
  // wheel keeps where it put the window.
  let keepLineVisible = false;
  let pending: unknown;
  let draft: unknown;
  // The stored fragment the reader asked to delete, waiting for `enter` or `esc`.
  // Like everything else here it is this closure's own state, so nothing is deleted
  // until the reader answers and closing the panel forgets the question.
  let confirm: unknown;
  // The fragments-only LIST row whose fragments the reader
  // asked to drop — the file and how many go — waiting for the same two keys.
  let dropConfirm: unknown;
  // The notes this panel holds, keyed by path — the fragments stored for a
  // file and its whole-file comment. Ephemeral like everything above: nothing is
  // written to disk, to session state or to any sink, and only the send carries them
  // out.
  const notes = new Map();
  // One preview per path, read once; a failed read keeps its own sentence.
  const previews = new Map();
  let completed = false;
  let disposed = false;

  const CARD = Object.freeze({ title: TITLE, tone: TONE });
  const BLANK_ITEM = Object.freeze({ painted: "", width: 0 });

  function repaint() {
    try {
      if (requestRender !== null) requestRender();
    } catch {
      // A hostile host callback never breaks the panel.
    }
  }

  function clipPlain(text, room) {
    const value = sanitize(text);
    if (room <= 0) return "";
    if (measure(helpers, value) <= room) return value;
    try {
      if (typeof helpers.truncateToWidth === "function") {
        const cut = helpers.truncateToWidth(value, room, "\u2026");
        if (typeof cut === "string") return cut;
      }
    } catch {
      // Fall through to the plain codepoint slice.
    }
    const chars = [...value];
    return chars.length <= room ? value : `${chars.slice(0, Math.max(0, room - 1)).join("")}\u2026`;
  }

  // Keep the tail of a path, which is what identifies the checkout.
  function elideLeft(text, room) {
    const value = sanitize(text);
    if (room <= 0) return "";
    if (measure(helpers, value) <= room) return value;
    const chars = [...value];
    let tail = "";
    for (let index = chars.length - 1; index >= 0; index -= 1) {
      const candidate = `${chars[index]}${tail}`;
      if (measure(helpers, candidate) > room - 1) break;
      tail = candidate;
    }
    return `\u2026${tail}`;
  }

  // The measurement seam the substrate takes: the same injected helpers the rows
  // are measured with, so a paint and a clip can never disagree.
  const metrics = {
    visibleWidth: (text) => measure(helpers, text),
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
      for (let at = 0; at < chars.length; at += Math.max(1, width)) {
        rows.push(chars.slice(at, at + Math.max(1, width)).join(""));
      }
      return rows.length > 0 ? rows : [""];
    },
  };

  function frameSide() {
    return paint(theme, FRAME_ROLE, FRAME_SIDE);
  }

  // One row of the card's body, framed with the same chrome `cardLine` draws. The
  // content is PLAIN and exactly the inner width; its roles are painted already.
  function frameRow(paintedContent) {
    const side = frameSide();
    return `${side} ${paintedContent} ${side}`;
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
    const rows = Math.max(0, Math.floor(value));
    // The overlay hands the picker the whole terminal, so the card takes its
    // share of it and never more than it was given.
    return Math.min(rows, Math.max(MIN_CARD_HEIGHT, Math.floor(rows * HEIGHT_RATIO)));
  }

  function paneLayout(inner) {
    const listWidth = Math.max(1, Math.min(LIST_MAX_WIDTH, Math.floor(inner * LIST_SHARE)));
    const previewWidth = Math.max(0, inner - listWidth - PANE_RULE_COLUMNS);
    return { listWidth, previewWidth };
  }

  function currentFolds() {
    let folded = foldedByOrder.get(order);
    if (!folded) {
      // An order that has not been chosen yet opens with every group folded.
      // Choosing one runs `foldsFor` with the highlighted path instead.
      folded = foldsFor(entries, order, undefined);
      foldedByOrder.set(order, folded);
    }
    return folded;
  }

  function rows() {
    return buildRows(entries, { order, folded: currentFolds(), query });
  }

  function selectedRow() {
    const list = rows();
    if (list.length === 0) return undefined;
    return list[Math.max(0, Math.min(list.length - 1, selected))];
  }

  function selectedPath() {
    const row = selectedRow();
    return row !== undefined && row.kind === "file" ? row.entry.path : undefined;
  }

  // A file row is the only row that can be previewed, marked, inserted or opened —
  // a group row is refused — while the cursor itself takes every row
  // of a tree order.
  function isFileRow(row) {
    return row !== undefined && row.kind === "file";
  }

  // The last row of the list: `end` stops there, group row or file row.
  function lastRow() {
    return Math.max(0, rows().length - 1);
  }

  /** An index clamped into the list: every row of a tree order takes the cursor. */
  function clampRow(list, index) {
    if (list.length === 0) return 0;
    return Math.max(0, Math.min(list.length - 1, Number.isFinite(index) ? Math.trunc(index) : 0));
  }

  /** Move the cursor to `index`, clamped; true when it moved. */
  function selectRow(index) {
    const list = rows();
    if (list.length === 0) return false;
    const next = clampRow(list, index);
    if (next === selected) return false;
    selected = next;
    previewScroll = 0;
    return true;
  }

  /**
   * One arrow, wheel or page step. Every row is a row the cursor may rest
   * on, a folder or extension group included, and a step past either end changes
   * nothing.
   */
  function moveSelection(delta) {
    const step = Number(delta);
    if (!Number.isFinite(step) || step === 0) return false;
    return selectRow(selected + Math.trunc(step));
  }

  function setQuery(next) {
    query = next;
    selected = 0;
    previewScroll = 0;
  }

  /**
   * Whether the marks a file carries are FRAGMENTS — a stored range.
   * A whole-file comment is not a fragment and never makes the row fragments-only.
   */
  function holdsFragments(path) {
    const note = path === undefined ? undefined : notes.get(path);
    return note !== undefined && note.ranges.length > 0;
  }

  /**
   * `tab` on the focused file row. A fully selected file is deselected at
   * once; a fragments-only file ASKS before every fragment it holds goes and
   * changes nothing until the reader answers; anything else
   * becomes a whole-file mark. So the footer's `tab` token states exactly one of
   * those two actions.
   */
  function toggleSelection() {
    const path = selectedPath();
    if (path === undefined) return false;
    if (selection.has(path)) {
      selection.delete(path);
      return true;
    }
    if (holdsFragments(path)) {
      // The fragments ARE the file's mark, so dropping them all is a question —
      // the list row asks it in the footer, the pane paints it under the last one.
      dropConfirm = { path, count: notes.get(path).ranges.length };
      return true;
    }
    selection.add(path);
    return true;
  }

  /**
   * `enter` on that question drops every fragment the file
   * holds, with the comments they carry. A file left with nothing holds no note at
   * all, exactly as the preview's own deletion leaves it.
   */
  function confirmFragmentDrop() {
    const asked = dropConfirm;
    dropConfirm = undefined;
    if (asked === undefined) return false;
    const note = notes.get(asked.path);
    if (note === undefined) return false;
    note.ranges.length = 0;
    if (typeof note.whole !== "string") notes.delete(asked.path);
    return true;
  }

  /**
   * space folds a group. The cursor rests on a group row — every row of a
   * tree order takes it — so the row folds itself; on a file row the group
   * folded is the one HOLDING that file, its folder in `tree` and its extension group
   * in `ext`. The toggled group row is then the row the cursor keeps, which is the IDE
   * behaviour the reader asked for and a row that always paints. A file at the
   * repository root has no folder to fold, a non-empty query holds every group open,
   * and the flat `files` order paints no group at all, so the key is inert in all
   * three cases. `enter` never folds.
   */
  function toggleFocusedGroup() {
    if (order === FLAT_ORDER || query.length > 0) return false;
    const list = rows();
    if (list.length === 0) return false;
    const index = clampRow(list, selected);
    const row = list[index];
    const target = row.kind === "group" ? row : holderGroup(list, index);
    if (target === null || target === undefined) return false;
    if (!toggleFold(target, currentFolds())) return false;
    const next = rows();
    const at = next.findIndex(
      (candidate) => candidate.kind === "group" && candidate.key === target.key,
    );
    selected = clampRow(next, at < 0 ? index : at);
    previewScroll = 0;
    return true;
  }

  /**
   * shift+space: ONE toggle over every group of the active order, through the
   * order module's own rule. A tree with any group still expanded collapses them all
   * — the ones holding the highlighted file included, so no group is held open — and
   * a tree whose groups are all collapsed expands them all instead.
   *
   * The cursor then parks on the group row the reader came from: the focused group
   * row itself, or the group that HELD the focused file. A nested folder hidden by
   * its own collapse cannot hold the cursor, so the nearest ancestor still painting
   * takes it (`src/web/test.ts` parks on `src`); a repository-root file in `tree` has
   * no group at all and simply keeps its row. The flat `files` order has nothing to
   * toggle and a query holds every group open, so the key is inert in both.
   */
  function toggleEveryGroup() {
    if (order === FLAT_ORDER || query.length > 0) return false;
    const list = rows();
    if (list.length === 0) return false;
    const index = clampRow(list, selected);
    const row = list[index];
    const path = row !== undefined && row.kind === "file" ? row.entry.path : undefined;
    // Deepest holder first, so the closest group row that still paints wins; a
    // focused group row is its own answer.
    let keys = holderKeys(path, order).slice().reverse();
    if (row !== undefined && row.kind === "group") keys = [row.key];
    if (!toggleEveryFold(entries, order, currentFolds())) return false;
    const next = rows();
    let at = -1;
    for (const key of keys) {
      at = next.findIndex((candidate) => candidate.kind === "group" && candidate.key === key);
      if (at >= 0) break;
    }
    if (at < 0 && path !== undefined) {
      at = next.findIndex(
        (candidate) => candidate.kind === "file" && candidate.entry.path === path,
      );
    }
    selected = clampRow(next, at < 0 ? index : at);
    previewScroll = 0;
    return true;
  }

  /** ctrl+o: the next order, with the highlight following the same FILE. */
  function cycleOrder() {
    const previous = selectedPath();
    order = nextOrder(order);
    // The order is chosen, not remembered — it opens with exactly the groups
    // holding the highlighted file and every other group collapsed.
    foldedByOrder.set(order, foldsFor(entries, order, previous));
    const list = rows();
    const moved =
      previous === undefined
        ? -1
        : list.findIndex((row) => row.kind === "file" && row.entry.path === previous);
    selected = clampRow(list, moved >= 0 ? moved : selected);
    if (selectedPath() !== previous) previewScroll = 0;
    return true;
  }

  /**
   * The stored notes this panel holds — every fragment and every whole-file
   * comment, in one count.
   */
  function noteCount() {
    let total = 0;
    for (const note of notes.values()) {
      total += note.ranges.length;
      if (typeof note.whole === "string") total += 1;
    }
    return total;
  }

  /**
   * The files the send carries — the Tab selection plus EVERY
   * file a note is stored for, which is exactly the set `insertionPaths()` returns. A
   * file whose only note is a whole-file comment keeps travelling after its mark goes,
   * so the counter counts it too, once each: the two can never disagree about how many
   * files `enter` pastes.
   */
  function sendFileCount() {
    const paths = new Set(selection);
    for (const path of notes.keys()) paths.add(path);
    return paths.size;
  }

  /**
   * Enter's payload: the selected files in LIST order, then any selection or
   * noted file a query hides in its own order. A file that only HOLDS A NOTE is listed
   * too — it is here for its fragments, not for a Tab mark — and no file is emitted
   * twice. The file that merely holds the list focus is never added: `enter` sends
   * what is selected and nothing else.
   */
  function insertionPaths() {
    const paths = [];
    const seen = new Set();
    const push = (path) => {
      if (seen.has(path)) return;
      seen.add(path);
      paths.push(path);
    };
    for (const row of rows()) {
      if (row.kind !== "file") continue;
      const path = row.entry.path;
      if (selection.has(path) || notes.has(path)) push(path);
    }
    for (const path of selection) push(path);
    for (const path of notes.keys()) push(path);
    return paths;
  }

  /**
   * C-C: the notes of the paths a send carries, ascending by list order and then by
   * start line — a file's own whole-file comment first, then its fragments, and two
   * fragments sharing a start line by their end, so the order is total — so the listing
   * `lib/files/files-insert.ts` formats reads in the same order as the panel. A fragment with
   * no comment carries no `comment`, and still lists its range.
   */
  function notesPayload(paths) {
    const payload = [];
    for (const path of paths) {
      const note = notes.get(path);
      if (note === undefined) continue;
      if (typeof note.whole === "string" && note.whole.length > 0)
        payload.push({ path, comment: note.whole });
      const ranges = note.ranges
        .slice()
        .sort((left, right) => left.start - right.start || left.end - right.end);
      for (const range of ranges) {
        const entry: { path: unknown; start: unknown; end: unknown; comment?: string } = {
          path,
          start: range.start,
          end: range.end,
        };
        if (range.comment.length > 0) entry.comment = range.comment;
        payload.push(entry);
      }
    }
    return payload;
  }

  /**
   * The line total of the highlighted file, read from the preview this panel already
   * CACHED for it — never a second read: a path that has not landed (or that is a
   * binary/error notice) has no line to move to.
   */
  function lineTotalOf(path) {
    const entry = path === undefined ? undefined : previews.get(path);
    if (entry === undefined || entry.status !== "ready") return 0;
    const landed = entry.preview;
    if (landed === null || typeof landed !== "object" || landed.kind !== "text") return 0;
    return Array.isArray(landed.lines) ? landed.lines.length : 0;
  }

  /** The note record a file owns, created by its first stored fragment or comment. */
  function noteOf(path) {
    const existing = notes.get(path);
    if (existing !== undefined) return existing;
    const created = { ranges: [] };
    notes.set(path, created);
    return created;
  }

  /**
   * The stored fragment of `path` whose range holds the 1-based `line`, or
   * `undefined`. Ranges never intersect, so there is at most one — which is what
   * makes the line focus name exactly one fragment to deselect or to comment.
   */
  function fragmentAt(path, line) {
    const note = path === undefined ? undefined : notes.get(path);
    if (note === undefined || !Number.isFinite(line)) return undefined;
    return note.ranges.find((range) => line >= range.start && line <= range.end);
  }

  /**
   * Whether the inclusive range `start`..`end` shares a line with a fragment the
   * path already stores — so a range that would cross one is refused instead of stored.
   */
  function rangeTouchesFragment(path, start, end) {
    const note = path === undefined ? undefined : notes.get(path);
    if (note === undefined) return false;
    return note.ranges.some((range) => range.start <= end && range.end >= start);
  }

  /** The sentence the confirmation paints — which fragment is going. */
  function deleteText(fragment) {
    return fragment.start === fragment.end
      ? `delete line ${fragment.start}`
      : `delete lines ${fragment.start}-${fragment.end}`;
  }

  /** The question the list row asks — every fragment of it goes. */
  function dropText(path, count) {
    return `deselect all ${count} fragment${count === 1 ? "" : "s"} of ${path}`;
  }

  /**
   * The confirmation this pane paints, as the fixed block the preview pane holds
   * in its own chrome — the stored fragment the preview asked to delete, or the whole
   * set of fragments the list row asked to drop for this file. It carries the words and
   * nothing positional: the pane paints it at the top, never under a line.
   */
  function confirmBlock(path) {
    if (path === undefined) return undefined;
    if (confirm !== undefined && confirm.path === path) {
      return { text: deleteText(confirm.fragment) };
    }
    if (dropConfirm !== undefined && dropConfirm.path === path) {
      return { text: dropText(path, dropConfirm.count) };
    }
    return undefined;
  }

  /** The stored fragments and whole-file comment of one path. */
  function storedFragments(path) {
    const note = notes.get(path);
    if (note === undefined) return undefined;
    const list = note.ranges.slice();
    // A whole-file comment carries no range, so the pane anchors it above line 1.
    if (typeof note.whole === "string") list.push({ comment: note.whole });
    return list;
  }

  /** `→` moves the focus into the focused file's preview, landing on line 1. */
  function enterPreviewFocus() {
    if (selectedPath() === undefined) return false;
    focus = "preview";
    lineFocus = 1;
    keepLineVisible = true;
    pending = undefined;
    draft = undefined;
    confirm = undefined;
    return true;
  }

  /** `←`, and the last level `esc` pops: the focus goes back to the list, its own state dropped. */
  function leavePreviewFocus() {
    focus = "list";
    lineFocus = 1;
    pending = undefined;
    draft = undefined;
    confirm = undefined;
    return true;
  }

  /**
   * One line step in the preview focus, clamped to `[1, lineTotal]`. While a
   * range is being chosen the SAME step moves its other end, which is what makes the
   * whole range follow the reader — and a step that would enter a stored fragment is
   * refused, so the end line stops on the line before it and no fragment is ever
   * created inside another.
   */
  function moveLineFocus(delta) {
    const step = Number(delta);
    if (!Number.isFinite(step) || step === 0) return false;
    const path = selectedPath();
    const total = lineTotalOf(path);
    if (total <= 0) return false;
    const next = Math.max(1, Math.min(total, lineFocus + Math.trunc(step)));
    if (next === lineFocus) return false;
    if (pending !== undefined && fragmentAt(path, next) !== undefined) return false;
    lineFocus = next;
    if (pending !== undefined) pending.to = next;
    keepLineVisible = true;
    return true;
  }

  /**
   * `tab` twice is one fragment. The first press starts the range on the
   * focused line, the arrows move its end, and the second press confirms it and
   * opens the comment input the range's last line earns. The range stays `pending`
   * while the comment is typed, so the pane keeps painting it as the focus band and
   * `esc` can pop exactly one level at a time.
   *
   * A line focus INSIDE a stored fragment starts no range at all: there `tab`
   * asks to delete that fragment instead, so one `tab` never means two things.
   */
  function chooseRangeEnd() {
    const total = lineTotalOf(selectedPath());
    if (total <= 0) return false;
    if (pending !== undefined) {
      const start = Math.min(pending.from, pending.to);
      const end = Math.max(pending.from, pending.to);
      // A range that would contain, overlap or touch a stored fragment is
      // refused rather than stored, so no fragment ever lands inside another.
      if (rangeTouchesFragment(selectedPath(), start, end)) {
        pending = undefined;
        return true;
      }
      lineFocus = end;
      draft = { path: selectedPath(), text: "", start, end };
      return true;
    }
    lineFocus = Math.max(1, Math.min(total, lineFocus));
    pending = { from: lineFocus, to: lineFocus };
    return true;
  }

  /**
   * `tab` in the preview focus, one action at a time. Inside a stored fragment
   * it opens ONE confirmation for that fragment — the range already stored is what
   * would go, never a new one — and everywhere else it chooses the range.
   */
  function chooseRangeOrDelete() {
    const path = selectedPath();
    if (pending === undefined) {
      const fragment = fragmentAt(path, lineFocus);
      if (fragment !== undefined) {
        confirm = { path, fragment };
        return true;
      }
    }
    return chooseRangeEnd();
  }

  /**
   * `enter` on the confirmation removes the range AND its comment. A file left
   * with no fragment and no whole-file comment holds no note at all, exactly as `tab`
   * on a fragments-only list row leaves it.
   */
  function deleteConfirmedFragment() {
    const asked = confirm;
    confirm = undefined;
    if (asked === undefined) return false;
    const note = notes.get(asked.path);
    if (note === undefined) return false;
    const at = note.ranges.indexOf(asked.fragment);
    if (at < 0) return false;
    note.ranges.splice(at, 1);
    if (note.ranges.length === 0 && typeof note.whole !== "string") notes.delete(asked.path);
    return true;
  }

  /**
   * `c` opens the comment of the fragment the line focus rests in, seeded with the
   * text it already carries, through the same draft input every other comment uses. A
   * line outside a stored fragment, and a range still being chosen, have no comment to
   * edit and the key is inert there.
   */
  function editFragmentComment() {
    if (pending !== undefined) return false;
    const path = selectedPath();
    const fragment = fragmentAt(path, lineFocus);
    if (fragment === undefined) return false;
    draft = {
      path,
      text: typeof fragment.comment === "string" ? fragment.comment : "",
      start: fragment.start,
      end: fragment.end,
      // The stored range being edited, so the save rewrites it in place instead of
      // pushing a second fragment on the same lines.
      target: fragment,
    };
    return true;
  }

  /**
   * `enter` stores what the reader typed. A fragment keeps its range and its
   * comment — an EMPTY one stores the range with no comment, which still lists — and
   * the reader stays in the preview focus on the fragment's last line, free to pick
   * another. A whole-file comment with nothing in it saves nothing at all.
   *
   * The first stored fragment REPLACES the whole-file mark, so the row
   * switches to the fragment role on that same paint and `tab` on it now drops the
   * fragments instead of the file mark.
   *
   * A file holds ONE selection mode, so that first fragment also drops the
   * whole-file note TOGETHER with the comment it carried — a file is never both.
   */
  function commitDraft() {
    const current = draft;
    if (current === undefined) return false;
    draft = undefined;
    // The cap the draft enforces is what a stored comment can hold, whatever
    // seeded this input — the one place a comment is ever written clips it.
    const comment = current.text.trim().slice(0, COMMENT_MAX_LENGTH);
    // Editing a stored fragment's comment rewrites that same range, and a
    // comment that trims to nothing is refused: nothing is stored and the fragment
    // keeps the one it had.
    if (current.target !== undefined) {
      if (comment.length > 0) current.target.comment = comment;
      return true;
    }
    // An EMPTY whole-file comment saves nothing and the draft just closes; the
    // fragment below keeps its range whether or not a comment came with it.
    if (current.end === undefined) {
      if (comment.length > 0) noteOf(current.path).whole = comment;
      return true;
    }
    // The file moves to the fragments mode as a whole, so the whole-file note
    // and the comment it carried go with the mark this fragment replaces.
    const note = noteOf(current.path);
    delete note.whole;
    note.ranges.push({ start: current.start, end: current.end, comment });
    selection.delete(current.path);
    lineFocus = current.end;
    pending = undefined;
    return true;
  }

  /**
   * `ctrl+n` comments the WHOLE-FILE mark under the cursor, so it is inert on a
   * group row, on a file the Tab selection does not hold and on a fragments-only
   * file — a fragment is the only way to comment part of a file, and the file's own
   * fragments carry their comments already. The input is a note above the first
   * line, and the focus moves into it, exactly as the range's comment input does.
   */
  function openWholeFileDraft() {
    const path = selectedPath();
    if (path === undefined || !selection.has(path)) return false;
    focus = "preview";
    lineFocus = 1;
    keepLineVisible = true;
    pending = undefined;
    draft = { path, text: "" };
    return true;
  }

  /** `esc` pops ONE level — the confirmation, the draft, the range, then the focus. */
  function popPreviewLevel() {
    if (confirm !== undefined) {
      confirm = undefined;
      return true;
    }
    if (draft !== undefined) {
      draft = undefined;
      return true;
    }
    if (pending !== undefined) {
      pending = undefined;
      return true;
    }
    return leavePreviewFocus();
  }

  /**
   * One highlighter call per preview, kept for that path: the preview module decides
   * WHEN to highlight; this seam makes sure a repaint cannot pay for it twice — the
   * highlight runs once per preview load, never per repaint.
   */
  function highlightOnce() {
    if (highlighter === undefined) return undefined;
    let cached: unknown;
    return (code, language) => {
      if (cached !== undefined && cached.code === code && cached.language === language)
        return cached.painted;
      const painted = highlighter(code, language);
      cached = { code, language, painted };
      return painted;
    };
  }

  function landedPreview(path) {
    const entry = previews.get(path);
    return entry !== undefined && entry.status === "ready" ? entry.preview : PENDING_PREVIEW;
  }

  function failPreview(path, error) {
    previews.set(path, {
      status: "ready",
      preview: { kind: "error", message: sentence(`Cannot read ${path}: ${errorMessage(error)}`) },
      highlight: undefined,
    });
  }

  /**
   * The lines the focused file ADDS against the comparison this panel already
   * counts — the same read the badges and the footer use, never the last `edit` the
   * session saw. A file `added`/`new` against it is added whole, so nothing is
   * diffed for it; a `clean` one adds nothing; and with no comparison to read there
   * is no band at all. Never rejects and never answers a sentence: a failed read is
   * no band, never an error row.
   */
  function addedRangesFor(entry) {
    if (comparisonName() === "") return Promise.resolve(undefined);
    const state = entry !== undefined && entry !== null ? entry.state : undefined;
    if (ADDED_STATES.includes(state)) return Promise.resolve(WHOLE_FILE_RANGES);
    if (state !== "modified" || loadAddedRanges === null) return Promise.resolve(undefined);
    let pending: unknown;
    try {
      pending = loadAddedRanges(entry.path);
    } catch {
      return Promise.resolve(undefined);
    }
    return Promise.resolve(pending).then(
      (read) =>
        read !== null && typeof read === "object" && read.ok === true && Array.isArray(read.ranges)
          ? read.ranges
          : undefined,
      () => undefined,
    );
  }

  /**
   * Read the highlighted file's preview once per open, and never inside the
   * paint: the frame that asks for the file is handed back FIRST, so the pane's own
   * `Loading preview …` row is what the reader sees while a whole-file read of a
   * long file runs. A short file lands on the next repaint and the row is never
   * seen. The map is the cache — a repaint, or coming back to a path already read,
   * costs no second read, and no other file is ever read. The band's ranges
   * are asked for in the same place and cached on the same entry, so neither a
   * repaint nor a scroll can read either one again.
   */
  function ensurePreview() {
    const row = selectedRow();
    const path = isFileRow(row) ? row.entry.path : undefined;
    if (path === undefined || previews.has(path)) return;
    if (loadPreview === null) {
      failPreview(path, new Error("no preview reader was supplied"));
      return;
    }
    const entry = { status: "loading", highlight: highlightOnce() };
    previews.set(path, entry);
    queueMicrotask(() => {
      // A panel that closed between the paint and this read asks for nothing.
      if (disposed || completed) return;
      const ranges = addedRangesFor(row.entry);
      let pending: unknown;
      try {
        pending = loadPreview(path);
      } catch (error) {
        failPreview(path, error);
        repaint();
        return;
      }
      Promise.all([Promise.resolve(pending), ranges]).then(
        ([preview, addedRanges]) => {
          if (disposed || completed) return;
          previews.set(path, {
            status: "ready",
            preview,
            ranges: addedRanges,
            highlight: entry.highlight,
          });
          repaint();
        },
        (error) => {
          if (disposed || completed) return;
          failPreview(path, error);
          repaint();
        },
      );
    });
  }

  function setPreviewScroll(next) {
    const wanted = Math.max(0, Math.min(previewScrollLimit, Math.trunc(next)));
    if (wanted === previewScroll) return false;
    previewScroll = wanted;
    // A scroll the reader asked for wins over the line focus's own ask — the
    // pane keeps where they put it, and the focused line may leave the window.
    keepLineVisible = false;
    return true;
  }

  function scrollPreview(delta) {
    if (delta === 0) return false;
    return setPreviewScroll(previewScroll + delta);
  }

  function settleListing(result) {
    if (disposed || completed) return;
    loaded = true;
    if (result === null || typeof result !== "object" || result.ok !== true) {
      entries = [];
      listingError =
        result !== null && typeof result === "object" && typeof result.message === "string"
          ? result.message
          : sentence("Cannot list repository files");
    } else {
      entries = Array.isArray(result.entries) ? result.entries : [];
      listingError = undefined;
    }
    // The listing is what the group keys are made of, so the trees' fold sets
    // are seeded from it — every group folded — the moment it lands.
    foldedByOrder.clear();
    for (const target of ORDERS) {
      if (target === FLAT_ORDER) continue;
      foldedByOrder.set(target, foldsFor(entries, target, undefined));
    }
    selected = clampRow(rows(), selected);
    repaint();
  }

  function loadListing() {
    if (loaded) return;
    if (loadEntries === null) {
      settleListing({
        ok: false,
        message: sentence("Cannot list repository files: no listing reader was supplied"),
      });
      return;
    }
    let pending: unknown;
    try {
      pending = loadEntries();
    } catch (error) {
      settleListing({
        ok: false,
        message: sentence(`Cannot list repository files: ${errorMessage(error)}`),
      });
      return;
    }
    Promise.resolve(pending).then(settleListing, (error) => {
      settleListing({
        ok: false,
        message: sentence(`Cannot list repository files: ${errorMessage(error)}`),
      });
    });
  }

  /**
   * The branch this scope is measured against, from the scope's own detail —
   * the footer's `↑n main` and the preview's band read the same field, so one panel
   * never measures two things at once.
   */
  function comparisonName() {
    const detail =
      scope.detail !== null && typeof scope.detail === "object" ? scope.detail : undefined;
    const name = detail === undefined ? undefined : detail.comparison;
    return typeof name === "string" ? sanitize(name.trim()) : "";
  }

  /**
   * The commits this checkout has that its comparison does not — ` · ↑3 main`
   * — read from the scope's own detail, so the title names what the badges are
   * measured against with no extra Git read. Only AHEAD is painted: a worktree is
   * almost always behind its principal branch, and `↑1 · ↓310` reads as a
   * contradiction even though both counts are true. Empty when the checkout is
   * level, when the detail is absent, or when the count was never measured.
   */
  function aheadField() {
    const detail =
      scope.detail !== null && typeof scope.detail === "object" ? scope.detail : undefined;
    if (detail === undefined) return "";
    const ahead = Number(detail.ahead);
    if (!Number.isFinite(ahead) || Math.trunc(ahead) <= 0) return "";
    const count = `${AHEAD_MARK}${Math.trunc(ahead)}`;
    const comparison = comparisonName();
    return comparison === ""
      ? `${DETAIL_SEPARATOR}${count}`
      : `${DETAIL_SEPARATOR}${count} ${comparison}`;
  }

  /**
   * The checkout's path rides the panel's OWN title — `Files · <path>` — so it
   * reads beside the panel's name and elides from its own left, which is what keeps
   * the tail that identifies the checkout. `cardTop` clips a heading's detail from
   * its RIGHT, so the path is elided here first, at exactly the columns the heading
   * leaves it, and the substrate is handed one that already fits.
   *
   * Adds the ahead field at the tail of that detail, and the field never gives
   * way: the path elides first, and when not even `MIN_DETAIL_COLUMNS` is left for a
   * path worth painting, the field keeps the row alone.
   */
  function titleDetail(width) {
    const room =
      width - TOP_CHROME_COLUMNS - HINT_COLUMNS - titleHeadWidth - TITLE_SEPARATOR_COLUMNS;
    if (room < MIN_DETAIL_COLUMNS) return undefined;
    const field = aheadField();
    const fieldWidth = field === "" ? 0 : measure(helpers, field);
    const root = sanitize(scope.root === undefined ? "" : scope.root);
    if (root !== "" && room - fieldWidth >= MIN_DETAIL_COLUMNS) {
      return `${elideLeft(root, room - fieldWidth)}${field}`;
    }
    // The path is gone or was never there: the field answers for the detail, and
    // only when it fits in the room the heading left it.
    const alone = field.replace(/^ /, "");
    if (alone !== "") return measure(helpers, alone) <= room ? alone : undefined;
    return root === "" ? undefined : elideLeft(root, room);
  }

  // The card the top rule draws: the panel's name, and the path as its detail when
  // the card has the room for one.
  function cardFor(width) {
    const detail = titleDetail(width);
    return detail === undefined ? CARD : { title: TITLE, tone: TONE, subtitle: detail };
  }

  // The right corner holds `esc` and nothing else. A card too narrow for the
  // hint paints no hint at all, exactly as before.
  function titleHint(width) {
    // cardTop spends five cells on the chrome and two around the hint it shows.
    const room = width - TOP_CHROME_COLUMNS - titleHeadWidth - 2;
    return room >= CLOSE_HINT.length ? CLOSE_HINT : undefined;
  }

  // The search row is the LIST pane's width, its right column left blank, so
  // the query reads as the list's own field and the preview owns the body beside
  // it.
  function searchRow(pane, inner) {
    const room = Math.max(0, Math.min(inner, pane.listWidth));
    let plain: unknown;
    let painted: unknown;
    if (query.length === 0) {
      plain = clipPlain(`${SEARCH_PROMPT} ${SEARCH_PLACEHOLDER}`, room);
      painted = paint(theme, "dim", plain);
    } else {
      const prompt = `${SEARCH_PROMPT} `;
      const shown = clipPlain(query, Math.max(0, room - measure(helpers, prompt)));
      plain = `${prompt}${shown}`;
      painted = `${paint(theme, "dim", SEARCH_PROMPT)} ${value(theme, shown)}`;
    }
    const padding = " ".repeat(Math.max(0, inner - measure(helpers, plain)));
    return frameRow(`${painted}${padding}`);
  }

  /**
   * The files the active query lists, counted through the row builder so the
   * number and the list can never disagree about what a query matches. Folding is
   * not a filter, so the flat `files` rows answer it.
   */
  function listedCount() {
    return buildRows(entries, { order: ORDERS[0], query }).filter(isFileRow).length;
  }

  /**
   * The info row's list cell: `listed/total (selected)`, then a `─` fill and
   * the active order right-aligned at the list pane's edge. It is the one place the
   * order is named: too narrow for it, the counts keep the column and the order gives
   * way, which only happens in a list pane under about 17 columns.
   */
  function infoItem(listWidth) {
    const stored = noteCount();
    const notes = stored === 1 ? ` \u00b7 1 note` : ` \u00b7 ${stored} notes`;
    const counts = `${listedCount()}/${entries.length} (${sendFileCount()})${stored > 0 ? notes : ""}`;
    const countsWidth = measure(helpers, counts);
    const orderText = order;
    const orderWidth = measure(helpers, orderText);
    let plain: unknown;
    let painted: unknown;
    if (listWidth >= countsWidth + orderWidth + 3) {
      const fill = BODY_RULE.repeat(listWidth - countsWidth - orderWidth - 2);
      plain = `${counts} ${fill} ${orderText}`;
      painted = `${value(theme, counts)} ${paint(theme, "dim", fill)} ${value(theme, orderText)}`;
    } else if (listWidth >= countsWidth + orderWidth + 1) {
      plain = `${counts} ${orderText}`;
      painted = `${value(theme, counts)} ${value(theme, orderText)}`;
    } else {
      plain = clipPlain(counts, listWidth);
      painted = value(theme, plain);
    }
    const padding = " ".repeat(Math.max(0, listWidth - measure(helpers, plain)));
    return { painted: `${painted}${padding}`, width: listWidth };
  }

  // The info row: the counts inside the list column, the pane rule, and the
  // preview's first row — its box top — riding the same row.
  function infoRow(pane, previewTopItem) {
    const side = frameSide();
    const rule = paint(theme, FRAME_ROLE, PANE_RULE);
    return `${side} ${padItem(infoItem(pane.listWidth), pane.listWidth)} ${rule} ${padItem(previewTopItem, pane.previewWidth)} ${side}`;
  }

  // The rule that closes the body under both columns, on its own row.
  function bodyRuleRow(inner) {
    return frameRow(paint(theme, FRAME_ROLE, BODY_RULE.repeat(Math.max(0, inner))));
  }

  /** What the panes paint instead of a list, or `undefined` when the list is real. */
  function stateLine() {
    if (listingError !== undefined) return { text: listingError, role: "error" };
    if (!loaded) return { text: LOADING_FILES, role: "dim" };
    if (entries.length === 0) return { text: NO_FILES, role: "dim" };
    if (rows().length === 0) return { text: `No files match "${sanitize(query)}"`, role: "dim" };
    return undefined;
  }

  function ageOf(entry) {
    if (typeof entry.age === "string" && entry.age.length > 0) return entry.age;
    if (Number.isFinite(entry.mtimeMs)) return formatAge(entry.mtimeMs, now);
    return "";
  }

  // The trailing badge and age, plain: `/changes` own letters — `A` for a file
  // the branch added, `M` for one it modified or that is dirty, `U` for one Git
  // does not track yet. A clean row paints neither.
  function suffixOf(entry) {
    if (entry.state === "clean") return "";
    const badge = BADGES[entry.state] ?? MODIFIED_BADGE;
    const age = ageOf(entry);
    return age === "" ? badge : `${badge} ${age}`;
  }

  function paintSuffix(suffix) {
    const [badge, ...rest] = suffix.split(" ");
    const paintedBadge = paint(theme, "accent", badge);
    return rest.length === 0
      ? paintedBadge
      : `${paintedBadge} ${paint(theme, "muted", rest.join(" "))}`;
  }

  // The label a file row paints. `files` and `ext` lead with the parent
  // directory and its `/` — the row reads `ruta/archivo` — and the name follows;
  // the `tree` order already places the file, so its label is the name alone.
  // `offset` is where the label starts inside the whole path, which is what the
  // matcher's indices address.
  function labelOf(entry, showDirectory) {
    const path = sanitize(entry.path);
    const slash = path.lastIndexOf("/");
    const name = slash < 0 ? path : path.slice(slash + 1);
    if (!showDirectory || slash < 0) {
      return { directory: "", name, text: name, offset: slash < 0 ? 0 : slash + 1 };
    }
    const directory = path.slice(0, slash + 1);
    return { directory, name, text: `${directory}${name}`, offset: 0 };
  }

  // One label painted per role — the directory in `dim`, the name in its own
  // role, and every character the matcher hit in the accent role (the palette's
  // `key`). The roles
  // are resolved over the CLIPPED plain text, so the painting never
  // moves a cell, and consecutive characters of one role are one painted run.
  function paintedLabel(label, shown, matchedIndices, nameRole, dimDirectory = true) {
    const limit =
      shown.endsWith("\u2026") && shown.length < label.text.length
        ? shown.length - 1
        : shown.length;
    const matched = new Set();
    for (const index of matchedIndices) {
      const at = index - label.offset;
      if (at >= 0 && at < limit) matched.add(at);
    }
    const directoryLength = dimDirectory ? Math.min(shown.length, label.directory.length) : 0;
    const roleAt = (at) => {
      if (matched.has(at)) return "key";
      if (at < directoryLength) return "dim";
      return nameRole;
    };
    const parts = [];
    let start = 0;
    while (start < shown.length) {
      const role = roleAt(start);
      let end = start + 1;
      while (end < shown.length && roleAt(end) === role) end += 1;
      const run = shown.slice(start, end);
      if (role === "key") parts.push(paint(theme, "accent", run));
      else if (role === "dim") parts.push(paint(theme, "dim", run));
      else if (role === "fragment") parts.push(paint(theme, FRAGMENT_MARK_ROLE, run));
      else if (role === "marked") parts.push(keyText(theme, run));
      else parts.push(value(theme, run));
      start = end;
    }
    return parts.join("");
  }

  // A group row's marker column: the cursor mark stays in the cell it always
  // occupies, and the chevron takes the Tab cell — which a group row never fills,
  // because a group is never marked, even though the row itself is focusable.
  // The column keeps its three cells, so a group name and a file name still
  // start in the same one.
  function groupMarkerPlain(cursor, folded) {
    return `${cursor ? CURSOR_MARK : " "}${folded ? GROUP_COLLAPSED_MARK : GROUP_EXPANDED_MARK} `;
  }

  // The marker column keeps its three cells and carries a theme role in
  // EVERY state — the focused row included, which a band would flatten into its own colour.
  // its band. A Tab-marked row's bar wears the accent `keyText`; a file holding a
  // stored fragment wears the SAME glyph in `FRAGMENT_MARK_ROLE` — the pane's margin
  // role, never a second string — so the two kinds of mark are one cell apart in
  // colour, and the same cell there is one mark. A file that was whole-marked and
  // then took its first fragment is fragments-only, so its bar is the fragment
  // one and the note alone counts. The cursor mark owns the first cell, so painting
  // the second one never moves it.
  function markerCell(cursor, marked, noted) {
    const lead = cursor ? CURSOR_MARK : " ";
    if (marked) return `${lead}${keyText(theme, SELECTION_MARK)} `;
    if (noted) return `${lead}${paint(theme, FRAGMENT_MARK_ROLE, SELECTION_MARK)} `;
    return `${lead}  `;
  }

  // One list row as `{ painted, width }`: `width` is its PLAIN width, so the
  // caller pads it without ever measuring a painted string.
  function listRowItem(row, index, focusedIndex, listWidth) {
    const cursor = index === focusedIndex;
    const mark = row.kind === "file" && selection.has(row.entry.path);
    // The file holds at least one stored fragment or comment.
    const noted = row.kind === "file" && notes.has(row.entry.path);
    const indent = " ".repeat(Math.max(0, row.depth) * GROUP_INDENT);
    const indentWidth = Math.max(0, row.depth) * GROUP_INDENT;

    if (row.kind === "group") {
      const room = Math.max(0, listWidth - MARKER_WIDTH - indentWidth);
      const shown = clipPlain(row.label, room);
      const padding = " ".repeat(
        Math.max(0, listWidth - MARKER_WIDTH - indentWidth - measure(helpers, shown)),
      );
      // A group row reads in the neutral grey role, never the file row's text
      // tone, focused row included — the focus band stays the focus cue, and the
      // theme's `bg`/`fg` resets do not cancel each other, so the grey survives it.
      const hoveredRow = !cursor && index === hovered;
      const paintedLabel = hoveredRow ? keyText(theme, shown) : label(theme, shown);
      const content = `${groupMarkerPlain(cursor, row.folded)}${indent}${paintedLabel}${padding}`;
      if (cursor) return { painted: paintFocused(theme, content, true), width: listWidth };
      return { painted: content, width: listWidth };
    }

    const entry = row.entry;
    // The row a fragments-only file paints — marker, name and trailing path —
    // reads in the fragment role, the way a whole-marked row reads in the key role.
    const fragmentsOnly = holdsFragments(entry.path) && !mark;
    const suffix = suffixOf(entry);
    const suffixWidth = measure(helpers, suffix);
    // The name leads and the state trails: a narrow pane costs the name first.
    const showsSuffix =
      suffixWidth > 0 && suffixWidth + MARKER_WIDTH + indentWidth + 1 <= listWidth;
    const labelRoom = Math.max(
      0,
      listWidth - MARKER_WIDTH - indentWidth - (showsSuffix ? suffixWidth + 1 : 0),
    );
    const nameLabel = labelOf(entry, row.showDirectory !== false);
    const shown = clipPlain(nameLabel.text, labelRoom);
    const gap = " ".repeat(
      Math.max(
        0,
        listWidth -
          MARKER_WIDTH -
          indentWidth -
          measure(helpers, shown) -
          (showsSuffix ? suffixWidth : 0),
      ),
    );
    const matchedIndices = Array.isArray(row.matchIndices) ? row.matchIndices : [];
    const paintedSuffix = showsSuffix ? paintSuffix(suffix) : "";
    const hoveredRow = !cursor && index === hovered;
    const nameRole = fragmentsOnly ? "fragment" : mark || hoveredRow ? "marked" : "text";
    // The label keeps its roles inside the focus band too, so the one row a
    // query narrows the list to still shows its dim directory, its name and the
    // characters that matched. A marked or fragment row already paints its name in
    // the accent family, so the match there is the same accent WITHOUT that row's
    // emphasis, and stays distinguishable from the text around it.
    const painted = `${markerCell(cursor, mark, noted)}${indent}${paintedLabel(
      nameLabel,
      shown,
      matchedIndices,
      nameRole,
      !fragmentsOnly,
    )}${gap}${paintedSuffix}`;
    return { painted: cursor ? paintFocused(theme, painted, true) : painted, width: listWidth };
  }

  function indicatorItem(text, width) {
    const shown = clipPlain(text, width);
    return {
      painted: label(theme, shown),
      width: Math.max(0, Math.min(width, measure(helpers, shown))),
    };
  }

  function listColumn(pane, bodyRows, hits) {
    const list = rows();
    const items = [];
    if (bodyRows <= 0 || list.length === 0) {
      for (let row = 0; row < bodyRows; row += 1) items.push(BLANK_ITEM);
      return items;
    }
    const focused = Math.max(0, Math.min(list.length - 1, selected));
    const costs = list.map(() => 1);
    let window = scrollWindow(costs, { budget: bodyRows, index: focused });
    // Indicators cost two rows; reserve them only when something remains on
    // either side AND the body can still show a row between them.
    if ((window.above || window.below) && bodyRows >= 4) {
      window = scrollWindow(costs, { budget: bodyRows - 2, index: focused });
    }
    if (window.above && items.length < bodyRows) {
      items.push(indicatorItem(`  \u2191 ${window.start} more`, pane.listWidth));
    }
    for (let index = window.start; index < window.end; index += 1) {
      hits.push({ y: BODY_TOP + items.length, index });
      items.push(listRowItem(list[index], index, focused, pane.listWidth));
    }
    if (window.below && items.length < bodyRows) {
      items.push(indicatorItem(`  \u2193 ${list.length - window.end} more`, pane.listWidth));
    }
    while (items.length < bodyRows) items.push(BLANK_ITEM);
    return items.slice(0, bodyRows);
  }

  /**
   * One preview cell painted: its own role first, then the band a painted row
   * carries as a BACKGROUND, so the glyphs keep the paint they already had. It is
   * as defensive as `lib/files/file-card.ts`'s `paintBackground` — a theme with no `bg`,
   * one that throws, or one that hands back something that is not the cell's text
   * leaves the plain paint, never a throw.
   *
   * A cell the pane marked `italic` is a comment's body, so the style is applied
   * to the whole cell BEFORE its role: the role's own reset then cannot cut the
   * italic run short, and a theme without the style leaves the cell plain.
   */
  function paintCell(cell) {
    const painted = paint(
      theme,
      cell.role,
      cell.italic === true ? theme.italic(cell.text) : cell.text,
    );
    if (typeof cell.bg !== "string" || cell.bg.length === 0) return painted;
    try {
      if (typeof theme.bg !== "function") return painted;
      const banded = theme.bg(cell.bg, painted);
      return typeof banded === "string" && banded.includes(painted) ? banded : painted;
    } catch {
      return painted;
    }
  }

  /**
   * The preview column, one row taller than the body: its FIRST row is what rides
   * the info row — the box's top border with the `line/total` position, or the
   * unboxed fallback's own position row — and the body rows follow it, so the box
   * closes on the list's last body row.
   */
  function previewColumn(pane, bodyRows) {
    const blank = { top: BLANK_ITEM, rows: new Array(Math.max(0, bodyRows)).fill(BLANK_ITEM) };
    if (pane.previewWidth <= 0) return blank;
    // The cursor can rest on a group row, which holds no file to read — the pane
    // then keeps its box and paints its own notice, so the column never collapses and
    // no position is claimed for a file that is not there.
    const path = selectedPath();
    const entry = path === undefined ? undefined : previews.get(path);
    const painted = previewRows(path === undefined ? NO_FILE_PREVIEW : landedPreview(path), {
      width: pane.previewWidth,
      height: bodyRows + 1,
      scroll: previewScroll,
      highlight: entry !== undefined ? entry.highlight : undefined,
      languageForPath,
      path,
      metrics,
      // The lines the comparison added, read with the preview and cached
      // with it — the paint itself reads nothing.
      addedRanges: entry === undefined ? undefined : entry.ranges,
      // The fragments and comments this panel stored for the file, so the
      // pane marks their lines and paints their comments inline.
      fragments: path === undefined ? undefined : storedFragments(path),
      // The line focus and the range being chosen, banded by the pane; the
      // window follows a line focus that just moved, so the reader never moves it out
      // of sight.
      focus:
        focus === "preview" && path !== undefined
          ? {
              line: lineFocus,
              selection: pending === undefined ? undefined : { from: pending.from, to: pending.to },
              keepVisible: keepLineVisible,
            }
          : undefined,
      // The comment being typed, painted after the range's last line — or above
      // the first one when it is a whole-file note (C-A's `after: 0`).
      draftComment:
        draft !== undefined && draft.path === path
          ? { after: draft.end === undefined ? 0 : draft.end, text: draft.text }
          : undefined,
      // The confirmation the reader is asked, painted as the pane's fixed first
      // block in the same chrome a comment row uses, so it stays in sight and states
      // which fragment goes before `enter` removes it — or, for the list row's
      // question, which file loses every fragment it holds.
      confirmBlock: confirmBlock(path),
    });
    // The painted window is what a scroll is clamped against, so the last page is
    // always full and the position indicator never lies.
    previewScrollLimit = painted.maxScroll;
    previewScroll = Math.max(0, Math.min(previewScrollLimit, previewScroll));
    const items = painted.rows.map((row) => ({
      painted: row.cells.map(paintCell).join(""),
      width: pane.previewWidth,
    }));
    while (items.length < bodyRows + 1) items.push(BLANK_ITEM);
    return {
      top: items[0] === undefined ? BLANK_ITEM : items[0],
      rows: items.slice(1, bodyRows + 1),
    };
  }

  function padItem(item, width) {
    const source = item === undefined ? BLANK_ITEM : item;
    return source.painted + " ".repeat(Math.max(0, width - source.width));
  }

  // The legend entries the active focus earns. The preview focus has bindings of its
  // own and none of the list's, so it paints its own legend — the draft one
  // only while a comment is being typed, the delete one only while the confirmation
  // holds the keyboard, because `enter` is inert otherwise.
  //
  // In the list focus, `tab` states the action it has on the FOCUSED row —
  // `deselect` on a whole-file mark and on a fragments-only row, `select` anywhere
  // else — and `ctrl+n note` is named only while a fully selected file holds the
  // focus, because a fragments-only file carries its comments in its fragments and
  // every other row has no whole file to comment.
  //
  // In the preview focus the same key names its own action — `deselect` while the
  // line focus is inside a stored fragment, `select` everywhere else.
  //
  // In the list focus the legend is the ORDERED list
  // above; `tab` states the action it has on the FOCUSED row, `ctrl+n note` is named
  // only while a fully selected file holds the focus (a fragments-only file carries its
  // comments in its fragments), `enter insert` only while the send would carry
  // something — a key that does nothing is never named — and the fragments-only
  // question replaces the whole legend with its two keys, as the preview's own
  // confirmation does.
  function footerEntries() {
    if (focus === "preview") {
      if (confirm !== undefined) return PREVIEW_DELETE_LEGEND;
      if (draft !== undefined) return PREVIEW_DRAFT_LEGEND;
      return fragmentAt(selectedPath(), lineFocus) === undefined
        ? PREVIEW_LEGEND
        : PREVIEW_DESELECT_LEGEND;
    }
    if (dropConfirm !== undefined) return LIST_DROP_LEGEND;
    const row = selectedRow();
    const path = row !== undefined && row.kind === "file" ? row.entry.path : undefined;
    const wholeFile = path !== undefined && selection.has(path);
    const deselectable = wholeFile || holdsFragments(path);
    const sendable = insertionPaths().length > 0;
    const legend = [];
    for (const entry of FOOTER_ENTRIES) {
      if (entry === TAB_SELECT_ENTRY)
        legend.push(deselectable ? TAB_DESELECT_ENTRY : TAB_SELECT_ENTRY);
      else if (entry === CTRL_N_ENTRY) {
        if (wholeFile) legend.push(entry);
      } else if (entry === ENTER_INSERT_ENTRY) {
        if (sendable) legend.push(entry);
      } else legend.push(entry);
    }
    if (order === FLAT_ORDER) return legend;
    // A non-empty query holds every group open, so the legend can never claim it
    // would expand them then.
    const collapsed = query.length === 0 && everyGroupFolded(entries, order, currentFolds());
    return treeLegend(legend, collapsed ? SHIFT_EXPAND_ENTRY : SHIFT_COLLAPSE_ENTRY);
  }

  // The footer: the legend names ONE option per key and nothing else. The
  // active order is named once, on the info row under the search row, so the footer
  // never repeats it and the legend keeps the whole row.
  function footerRow(inner) {
    const legend = legendRow(theme, footerEntries(), inner, (text) => measure(helpers, text));
    // The row is exactly the frame's width, so the legend is padded to the edge.
    const pad = " ".repeat(Math.max(0, inner - measure(helpers, legend)));
    return frameRow(`${legend}${pad}`);
  }

  function render(width) {
    const requested = Number(width);
    const w = Number.isFinite(requested) ? Math.floor(requested) : 0;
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
      return [clipPlain(`${TITLE} \u2014 enlarge the terminal`, w)];
    }
    const inner = cardInnerWidth(w);
    const bodyRows = Math.max(0, height - CHROME_ROWS - BODY_RULE_ROWS);
    // A page move crosses what the reader can see.
    pageRows = Math.max(1, bodyRows);
    const pane = paneLayout(inner);
    ensurePreview();

    const hits = [];
    const state = stateLine();
    // The preview is asked for the body plus the row it rides, so the box's top
    // border lands on the info row and its bottom border on the last body row.
    // A state line has no file to preview, so its right column stays blank.
    const preview = state === undefined ? previewColumn(pane, bodyRows) : undefined;
    const lines = [
      cardTop(cardFor(w), theme, w, titleHint(w), metrics),
      searchRow(pane, inner),
      infoRow(pane, preview === undefined ? BLANK_ITEM : preview.top),
    ];
    if (state !== undefined) {
      // The empty, pending and failed lines are unchanged: one full-width row, the
      // rest of the body blank.
      if (bodyRows > 0) {
        const shown = clipPlain(state.text, inner);
        const padding = " ".repeat(Math.max(0, inner - measure(helpers, shown)));
        lines.push(frameRow(`${paint(theme, state.role, shown)}${padding}`));
        for (let row = 1; row < bodyRows; row += 1) lines.push(frameRow(" ".repeat(inner)));
      }
    } else {
      const left = listColumn(pane, bodyRows, hits);
      const rule = paint(theme, FRAME_ROLE, PANE_RULE);
      for (let row = 0; row < bodyRows; row += 1) {
        const side = frameSide();
        lines.push(
          `${side} ${padItem(left[row], pane.listWidth)} ${rule} ${padItem(preview.rows[row], pane.previewWidth)} ${side}`,
        );
      }
    }
    lines.push(bodyRuleRow(inner));
    lines.push(footerRow(inner));
    lines.push(cardBottom(TONE, theme, w, undefined, metrics));

    pointerFrame =
      completed || disposed
        ? undefined
        : {
            width: w,
            height: lines.length,
            bodyTop: BODY_TOP,
            bodyRows,
            // The box's top border rides the info row, so that row is part of the
            // preview for the pointer.
            previewTop: INFO_TOP,
            listStart: 2,
            listEnd: 2 + pane.listWidth,
            previewStart: 2 + pane.listWidth + PANE_RULE_COLUMNS,
            previewEnd: 2 + inner,
            hits,
          };
    return lines;
  }

  function keyMatches(data, names) {
    for (const name of names) {
      try {
        if (typeof helpers.matchesKey === "function" && helpers.matchesKey(data, name)) return true;
      } catch {
        // A throwing matcher never matches; the spelled fallback decides below.
      }
    }
    let text = typeof data === "string" ? data : (data && (data.name || data.key)) || "";
    if (typeof text === "string" && Object.hasOwn(KEY_SEQUENCES, text)) {
      text = KEY_SEQUENCES[text];
    }
    return names.some((name) => text === name);
  }

  function isRelease(data) {
    try {
      return typeof helpers.isKeyRelease === "function" && helpers.isKeyRelease(data) === true;
    } catch {
      return false;
    }
  }

  function complete() {
    completed = true;
    pointerFrame = undefined;
    hovered = undefined;
  }

  /**
   * Settle the panel. Nothing repaints here: the host owns the frame the
   * panel leaves behind. `onClose` is the extension's single close path, and it
   * settles the overlay and then forces one full repaint while the terminal is
   * still the session's — the editor handoff only starts after that, from
   * the resolved overlay, so nothing here has to choose between the two.
   */
  function finish(action) {
    if (completed || disposed) return;
    if (action === "insert") {
      const paths = insertionPaths();
      if (paths.length === 0) return;
      // C-C: ONE object — the paths and the notes they carry, which is what tells the
      // wiring whether today's reference list or the ordered listing is the text.
      const request = { paths, notes: notesPayload(paths) };
      complete();
      // The overlay closes even when the paste throws: a completed panel with
      // dead input would strand the session in the picker.
      try {
        if (onInsert !== null) onInsert(request);
      } finally {
        if (onClose !== null) onClose();
      }
      return;
    }
    const path = action === "open" ? selectedPath() : undefined;
    if (action === "open" && path === undefined) return;
    complete();
    try {
      if (path !== undefined && onOpen !== null) onOpen(path);
    } finally {
      if (onClose !== null) onClose();
    }
  }

  function touch() {
    pointerFrame = undefined;
    hovered = undefined;
  }

  /**
   * The preview focus's own keymap, and NONE of the list's. `esc` pops
   * one level and never closes the panel from here; the confirmation that asks before
   * a stored fragment goes holds the keyboard until it is answered; with a draft open
   * only `enter`, `backspace` and the printable characters do anything, and they edit
   * that draft alone — never the query. With no draft the arrows move the line focus,
   * `tab` chooses a fragment or asks to delete one, and `c` edits a fragment's comment.
   */
  function handlePreviewInput(data) {
    if (keyMatches(data, ["escape"])) {
      if (popPreviewLevel()) repaint();
      return;
    }
    // `enter` deletes the fragment the confirmation names and every other key is
    // inert, so a held key can never delete something the reader did not read.
    if (confirm !== undefined) {
      if (keyMatches(data, ["enter"]) && deleteConfirmedFragment()) repaint();
      return;
    }
    if (draft !== undefined) {
      if (keyMatches(data, ["enter"])) {
        if (commitDraft()) repaint();
        return;
      }
      if (keyMatches(data, ["backspace"])) {
        if (draft.text.length > 0) {
          draft.text = draft.text.slice(0, -1);
          repaint();
        }
        return;
      }
      if (isSinglePrintable(data)) {
        // The comment is capped, so the character past the cap never lands in the
        // draft — and `backspace` still frees a cell of it.
        if (draft.text.length < COMMENT_MAX_LENGTH) {
          draft.text += data;
          repaint();
        }
      }
      return;
    }
    if (keyMatches(data, ["left"])) {
      if (leavePreviewFocus()) repaint();
      return;
    }
    if (keyMatches(data, ["up"])) {
      if (moveLineFocus(-1)) repaint();
      return;
    }
    if (keyMatches(data, ["down"])) {
      if (moveLineFocus(1)) repaint();
      return;
    }
    // `c` edits the comment of the fragment the line focus rests in.
    if (keyMatches(data, ["c"])) {
      if (editFragmentComment()) repaint();
      return;
    }
    if (keyMatches(data, ["tab"])) {
      if (chooseRangeOrDelete()) repaint();
      return;
    }
    // Everything else — `enter`, the list's keys and the bare characters — is inert
    // here: a character never edits the query from this focus.
  }

  function handleInput(data) {
    if (completed || disposed || isRelease(data)) return;
    touch();
    // ctrl+c quits the panel from either focus; the footer never names it.
    if (keyMatches(data, ["ctrl+c"])) {
      finish("close");
      return;
    }
    if (focus === "preview") {
      handlePreviewInput(data);
      return;
    }
    // The question a fragments-only `tab` asked holds the
    // keyboard until it is answered — `enter` drops them, `esc` keeps every one of
    // them — exactly as the preview's own confirmation does.
    if (dropConfirm !== undefined) {
      if (keyMatches(data, ["enter"])) {
        if (confirmFragmentDrop()) repaint();
      } else if (keyMatches(data, ["escape"])) {
        dropConfirm = undefined;
        repaint();
      }
      return;
    }
    // ctrl+j/k scroll the preview and the ctrl+shift forms are the same action
    // for terminals where they are the deliverable shape. A bare line feed
    // is ctrl+j here, so it scrolls instead of inserting.
    if (keyMatches(data, ["ctrl+shift+j", "ctrl+j"])) {
      if (scrollPreview(1)) repaint();
      return;
    }
    if (keyMatches(data, ["ctrl+shift+k", "ctrl+k"])) {
      if (scrollPreview(-1)) repaint();
      return;
    }
    // ctrl+home/ctrl+end and home/end are compatibility bindings: they work and
    // the footer never names them.
    if (keyMatches(data, ["ctrl+home"])) {
      if (setPreviewScroll(0)) repaint();
      return;
    }
    if (keyMatches(data, ["ctrl+end"])) {
      if (setPreviewScroll(previewScrollLimit)) repaint();
      return;
    }
    if (keyMatches(data, ["up"])) {
      if (moveSelection(-1)) repaint();
      return;
    }
    if (keyMatches(data, ["down"])) {
      if (moveSelection(1)) repaint();
      return;
    }
    // Right moves the focus into the focused file's preview, landing on line 1.
    // `left` is the preview's way back, so it is inert in the list focus.
    if (keyMatches(data, ["right"])) {
      if (enterPreviewFocus()) repaint();
      return;
    }
    // The page moves cross the rows the last paint showed. They are compatibility
    // bindings the footer never names, exactly as home/end are.
    if (keyMatches(data, ["pageup", "pageUp"])) {
      if (moveSelection(-Math.max(1, pageRows))) repaint();
      return;
    }
    if (keyMatches(data, ["pagedown", "pageDown"])) {
      if (moveSelection(Math.max(1, pageRows))) repaint();
      return;
    }
    if (keyMatches(data, ["home"])) {
      if (selectRow(0)) repaint();
      return;
    }
    if (keyMatches(data, ["end"])) {
      if (selectRow(lastRow())) repaint();
      return;
    }
    if (keyMatches(data, ["tab"])) {
      if (toggleSelection()) repaint();
      return;
    }
    // shift+space toggles every group of the active order in one press, and
    // only where the order paints groups.
    if (keyMatches(data, ["shift+space"])) {
      if (toggleEveryGroup()) repaint();
      return;
    }
    // Ctrl+n comments the whole-file mark under the cursor. Inert on a group row
    // and on a file the Tab selection does not hold.
    if (keyMatches(data, ["ctrl+n"])) {
      if (openWholeFileDraft()) repaint();
      return;
    }
    // Space is fzf's AND separator while typing a query, so a search can hold
    // several terms (`README md`). With an empty query it keeps folding the focused
    // group row; a non-empty query holds every group open, so there is nothing to fold.
    if (keyMatches(data, ["space"])) {
      if (query.length > 0) {
        setQuery(`${query} `);
        repaint();
        return;
      }
      if (toggleFocusedGroup()) repaint();
      return;
    }
    if (keyMatches(data, ["ctrl+o"])) {
      if (cycleOrder()) repaint();
      return;
    }
    if (keyMatches(data, ["escape"])) {
      finish("close");
      return;
    }
    if (keyMatches(data, ["enter"])) {
      // Enter is ONLY the insert key, in every order. On a file row the payload is
      // the Tab marks plus every path that holds a note; on a group row it is the
      // Tab marks alone. `finish('insert')` sends nothing — and keeps the panel open —
      // while there is no mark to carry, so the focused file is never pasted merely
      // because it holds the focus. The panel never folds here — folding stays on space,
      // shift+space and the click.
      finish("insert");
      return;
    }
    if (keyMatches(data, ["ctrl+e"])) {
      finish("open");
      return;
    }
    if (keyMatches(data, ["backspace"])) {
      if (query.length > 0) {
        setQuery(query.slice(0, -1));
        repaint();
      }
      return;
    }
    if (keyMatches(data, ["ctrl+u"])) {
      if (query.length > 0) {
        setQuery("");
        repaint();
      }
      return;
    }
    if (isSinglePrintable(data)) {
      setQuery(query + data);
      repaint();
    }
  }

  /** Mouse events are local to the last painted card, including its borders. */
  function handleMouse(event) {
    if (completed || disposed || event === null || typeof event !== "object") return undefined;
    // The question a fragments-only `tab` asked holds the
    // pointer too, so the row it names is still the focused one when it is answered.
    if (dropConfirm !== undefined) return { handled: true, render: false };
    const moving = event.type === "move" && event.button === "none";
    const frame = pointerFrame;
    if (!frame || event.width !== frame.width || event.height !== frame.height) {
      pointerFrame = undefined;
      const changed = hovered !== undefined;
      hovered = undefined;
      return changed && moving ? { handled: true, render: true } : undefined;
    }
    const inBody = event.y >= frame.bodyTop && event.y < frame.bodyTop + frame.bodyRows;
    const inList = inBody && event.x >= frame.listStart && event.x < frame.listEnd;
    const inPreview =
      event.y >= frame.previewTop &&
      event.y < frame.bodyTop + frame.bodyRows &&
      event.x >= frame.previewStart &&
      event.x < frame.previewEnd;
    const hit = inList ? frame.hits.find((candidate) => candidate.y === event.y) : undefined;
    if (moving) {
      const changed = hovered !== (hit === undefined ? undefined : hit.index);
      hovered = hit === undefined ? undefined : hit.index;
      if (changed) repaint();
      return { handled: true, render: changed };
    }
    if (event.type === "wheel" && event.wheelDelta) {
      const delta = Math.sign(Number(event.wheelDelta));
      if (inList) {
        // The list's actions belong to the list focus, so a wheel over it moves
        // no selection while the preview holds the focus.
        if (focus === "preview") return { handled: true, render: false };
        const changed = moveSelection(delta);
        if (changed) repaint();
        return { handled: true, render: changed };
      }
      if (inPreview) {
        const changed = scrollPreview(delta);
        if (changed) repaint();
        return { handled: true, render: changed };
      }
      return undefined;
    }
    if (event.button !== "left") return undefined;
    // A preview click never breaks the panel and never changes the selection.
    if (inPreview) return { handled: true, render: false };
    if (!inList) return undefined;
    // The preview focus takes none of the list's actions, the pointer's included.
    if (focus === "preview") return { handled: true, render: false };
    if (event.type === "press") return { handled: true, render: false };
    if (event.type !== "click" || hit === undefined) return undefined;
    const list = rows();
    const row = list[hit.index];
    if (row !== undefined && row.kind === "group") {
      // A click parks the cursor on the group row exactly as on a file row, and the
      // fold still happens with it, so the reader lands on the row it clicked and
      // `space` then has that row — `enter` is left to insert. A query holds
      // every group open, so only the focus moves then.
      const focused = selectRow(hit.index);
      if (query.length > 0) {
        if (focused) repaint();
        return { handled: true, render: focused };
      }
      if (!toggleFold(row, currentFolds())) {
        if (focused) repaint();
        return { handled: true, render: focused };
      }
      // The toggled group row keeps the cursor: it always paints, so the click never
      // leaves the reader on a row that just disappeared. The fold itself is what the
      // panel repaints for.
      const next = rows();
      const at = next.findIndex(
        (candidate) => candidate.kind === "group" && candidate.key === row.key,
      );
      selectRow(at < 0 ? hit.index : at);
      repaint();
      return { handled: true, render: true };
    }
    const changed = selectRow(hit.index);
    if (changed) repaint();
    return { handled: true, render: changed };
  }

  function invalidate() {
    pointerFrame = undefined;
    hovered = undefined;
  }

  function dispose() {
    disposed = true;
    pointerFrame = undefined;
    hovered = undefined;
    previews.clear();
  }

  loadListing();

  return { render, handleInput, handleMouse, invalidate, dispose };
}

export { createFilesPickerView, FOOTER_ENTRIES };
