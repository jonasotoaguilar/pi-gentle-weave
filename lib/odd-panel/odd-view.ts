// @ts-nocheck
// biome-ignore-all lint/suspicious/noControlCharactersInRegex: parses mouse wheel and escape byte sequences
// Odd viewer component.
//
// The left pane takes a narrower list share (see ODD_LIST_SHARE) and its documents are ONE
// continuously scrolling window — `←`/`→` move it a screenful and the focused
// document always stays inside it; there is no pager and no page marker.
//
// The list opens in the loader's own sequence — most recently modified
// document first — and ONE shortcut (`s`) alternates it with a case-insensitive
// alphabetical order. The focused document survives the toggle, the visible
// window re-anchors on its new position, and the footer names both the key and
// the ACTIVE order.
//
// The host component contract Pi asks for: the factory returns
// { render(width), handleInput(data), invalidate(), handleMouse(event) }.
// Selection and scroll are LOCAL state: no key writes, notifies or reloads,
// and `esc` finishes through done(null). Nothing here reads or writes
// during render: the document is read once per view and scrolling only
// moves the window.
//
// The view is read-only with respect to the checkout↔document
// association. The `assigned`, `saveAssignment` and `assignmentEnabled`
// options the existing callers still pass are accepted and ignored — no
// mark, no toggle, no save — and the association lives in the worktree
// detail instead.
//
// The list is ONE flat listing. The caller
// owns the model — it hands over `groups`, one entry per checkout carrying the
// documents that checkout holds, already elected so an ODD NAME appears once —
// and this view never runs git: it flattens the model through
// lib/odd-panel/odd-listing.ts, the module the degraded menu reads too, so a row's label and
// the listing's order are decided once for both surfaces. Each row carries only
// the document's name; where its copy lives (`main` or the worktree's own name)
// rides the focused document's preview header instead — and the rows are ordered
// by modification time, the most recently created or modified first (then the name,
// then the checkout, all code units). There is no division by checkout: no group
// header row, no fold state and no `enter opens this group` hint. `a` still decides
// WHICH checkouts are candidates — the session's registered worktrees or every
// worktree Git lists — by flipping a local mode, reporting the new value once
// through `onToggleAll`, and letting the caller reload the groups, which land back
// through `applyGroups`, the grouped sibling of `applyDocs`. With `groups` absent
// the panel is exactly the flat listing it was before this unit: the caller's own
// `docs`, with no checkout column.
//
// The TUI helpers arrive injected (visibleWidth/truncateToWidth/matchesKey/
// isKeyRelease) because @earendil-works/pi-tui is a lazily imported peer of
// this package: the command loads it and passes it down, and the raw-byte
// fallbacks below keep the keys working when a host provides none. Layout
// follows the reference Changes view: a framed two-pane card, list on the
// left, document on the right, the keys on the ONE row above the bottom rule.

import { formatOddTaskCounter } from "../odd/counter.ts";
import { parseOddDocument } from "../odd/parse.ts";
import * as scrollKeys from "../shared/preview-scroll-keys.ts";
// The ONE palette both readers share. Every footer key, footer
// description, frame title, count, label and live search value paints through
// it, so a shortcut key is always distinguishable from the words beside it and
// this view keeps no second copy of the hostile-theme guards.
import * as palette from "../shared/tui-paint.ts";
import * as layout from "../shared/view-layout.ts";
// The ONE flat listing, shared with the degraded `/odd` menu. The panel
// hands this module its grouped model and draws the entries it answers — labels,
// checkout names and the mtime order all come from here, so the two surfaces can
// never disagree about what a row is called, where it lives or which comes first.
import * as oddListing from "./odd-listing.ts";
import { renderOddMarkdown, stripAnsi } from "./odd-markdown.ts";

const paint = palette.paint;
const emphasize = palette.emphasize;
const highlight = palette.highlight;

const MIN_WIDTH = 24;
// The odd list's own share of the inner width — narrower than the shared
// reader rule, because the list rows carry only document names now (the
// origin moved to the preview header), so the preview gets the room. The
// shared pane floors still protect narrow terminals. The shared constant
// in view-layout.ts is deliberately left alone for its other readers.
const ODD_LIST_SHARE = 0.22;
// The initial list width, until the host paints the first frame and the
// odd list share reports the real one: a conventional 80-column terminal.
const DEFAULT_LIST_WIDTH = layout.paneWidths(layout.innerWidth(80), {
  listShare: ODD_LIST_SHARE,
}).left;
const EMPTY_LIST = "no odd documents";
const EMPTY_HINT = "create one under odd/tasks/";
// ONE legend, ONE terminal row — every key rides the same row instead of
// a second footer row. `text` is the full token, `short` the compact form used
// when the full one does not fit, and `priority` decides what a
// still-too-wide legend drops first (lowest first), so `esc close` outlives
// every other hint.
//
// Supersedes the earlier split: ALL hints belong to the footer, including
// the search key, so the search row above carries the query alone.
//
// The preview scroll hints are NOT listed here. They come from the shared
// binding helper and are spliced after the selection hint in `contentKeys()`,
// so this legend and that handler can never disagree about the pair.
//
// Every scroll hint names the pane it moves, so the list and the document
// can never be read as the same binding: a generic paging key is not offered twice.
//
// The list scroll pair keeps its BINDING but no legend token: `←`/`→` already read as
// movement, the document token beside them names its own target, and `[`/`]` are
// undocumented alternates. The handler below still resolves `←`/`→` and `[`/`]`.
const CONTENT_KEYS = [
  { key: "↑↓", text: "↑↓ select", short: "↑↓", priority: 60 },
  // The legend spells the lowercase search key; `T` keeps opening the box.
  { key: "t", text: "t search", short: "t", priority: 45 },
  { key: "o", text: "o open", short: "o open", priority: 40 },
  { key: "esc", text: "esc close", short: "esc close", priority: 70 },
];

// The two list orders and the ONE key that alternates them. `recent` is
// the loader's own sequence (lib/odd-panel/odd-docs.ts already sorts by modification
// time, newest first), so this view never re-sorts it; `name` is a sorted COPY
// of the same documents. `s` is free — no other binding in this view uses it —
// and a single token keeps the one-row legend cheap.
type OddOrder = "recent" | "name";
const ORDER: { readonly RECENT: OddOrder; readonly NAME: OddOrder } = Object.freeze({
  RECENT: "recent",
  NAME: "name",
});
const ORDER_KEY = "s";
// The answer a reload seam resolves when its request was SUPERSEDED.
// "No stale result may land" means this view must do NOTHING at all with it: no
// listing, no re-read, no scroll reset, no footer token, no repaint — the frame on
// screen belongs to a LATER request and stays exactly as the reader left it.
// `Symbol.for` keeps one identity even when a caller reloads this module and holds
// its own require of it, so the caller can name the sentinel without a second copy
// of the key string.
const RELOAD_SUPERSEDED = Symbol.for("odd-view.reload-superseded");

// Retained bodies stay bounded: a long session that reads many documents
// would otherwise hold every rendered document for the view's lifetime.
const MAX_RETAINED_DOCUMENTS = 8;

// While the filter box holds the keyboard the footer names THAT interaction
// once: enter keeps the filter, Delete clears the whole query and Backspace
// edits one character. Each is a single token so the extra keys never
// inflate the ONE legend row.
const SEARCH_KEYS = [
  { key: "type", text: "type to filter", short: "type", priority: 40 },
  { key: "del", text: "del clear", short: "del", priority: 50 },
  { key: "bksp", text: "bksp edit", short: "bksp", priority: 20 },
  // A row names ONE key per action and `enter` is the base one. `esc`
  // keeps the filter as well, but only as a compatibility alternate for other
  // terminals: it still works and is never printed.
  { key: "enter", text: "enter keep", short: "enter", priority: 60 },
];

// `J`/`K` are the preview paging keys now (the shared binding helper
// resolves them before any list key), so a loose case fallback must never let
// them answer for the `j`/`k` selection bindings — and never the reverse.
const SHIFTED_TWINS = new Set(["j", "k"]);

// Raw terminal bytes per key id, mirroring the installed pi-tui keys.js
// legacy sequences.
// Bounded to the keys this view binds, so the preview stays drivable when
// the host helper module is absent (a scroll key that reads as frozen is
// worse than a redundant fallback). The preview scroll keys are not here:
// lib/shared/preview-scroll-keys.ts owns them, so the handler and the legend can
// never disagree about which pair is live.
const RAW_KEY_BYTES = {
  escape: ["\x1b"],
  "ctrl+c": ["\x03"],
  backspace: ["\x7f", "\b"],
  up: ["\x1b[A"],
  down: ["\x1b[B"],
  left: ["\x1b[D", "\x1bOD"],
  right: ["\x1b[C", "\x1bOC"],
  delete: ["\x1b[3~", "\x1b[57427u"],
  home: ["\x1b[H", "\x1bOH", "\x1b[1~", "\x1b[57423u"],
  end: ["\x1b[F", "\x1bOF", "\x1b[4~", "\x1b[57424u"],
};

// Mouse wheel as SGR / legacy X10 bytes: some hosts deliver the wheel through
// handleMouse, older ones through the input stream. Both are parsed here so a
// wheel notch scrolls the preview either way. Button bit 64 flags the wheel;
// bits 0-1 are the direction (0 = up, 1 = down).
const WHEEL_SGR = /^\x1b\[<(\d+);\d+;\d+[Mm]$/;
const WHEEL_LEGACY = /^\x1b\[M([\s\S]{3})$/;

function wheelDeltaFromInput(data) {
  if (typeof data !== "string" || data.length < 6 || data[0] !== "\x1b") return undefined;
  let button: number | undefined;
  const sgr = WHEEL_SGR.exec(data);
  if (sgr) {
    button = Number.parseInt(sgr[1], 10);
  } else {
    const legacy = WHEEL_LEGACY.exec(data);
    if (!legacy) return undefined;
    button = legacy[1].charCodeAt(0) - 32;
  }
  if (!Number.isFinite(button) || (button & 64) === 0) return undefined;
  const direction = button & 3;
  if (direction !== 0 && direction !== 1) return undefined;
  return direction === 0 ? -1 : 1;
}

function measure(helpers, text) {
  try {
    if (helpers && typeof helpers.visibleWidth === "function") {
      const size = Number(helpers.visibleWidth(text));
      if (Number.isFinite(size)) return size;
    }
  } catch {
    // Fall through to the ANSI-stripped codepoint count.
  }
  return [...stripAnsi(text)].length;
}

// Every paint re-wraps every listed document name — once to measure the
// rows it costs for paging, once to paint the rows actually shown — so a long
// list paid its whole wrap per keystroke. This memo is owned by ONE view
// instance and keyed by the EXACT name text, the list width and both row
// prefixes (the focus marker changes the rows), so only an unchanged name can
// hit it: a renamed or reloaded list, a resized pane or a moved cursor always
// wraps again and a stale row is unpaintable.
const LABEL_MEMO_ENTRIES = 2000;

function createLabelRows(helpers, limit = LABEL_MEMO_ENTRIES) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : LABEL_MEMO_ENTRIES;
  const entries = new Map();
  // The returned rows are read-only for the callers (cost = length, paint =
  // copy each row), so a hit may hand back the same array.
  return function labelRows(text, width, first, rest) {
    const key = `${width}\u0000${first}\u0000${rest}\u0000${text}`;
    const cached = entries.get(key);
    if (cached) {
      // Re-insert, so the Map's own order is the eviction order.
      entries.delete(key);
      entries.set(key, cached);
      return cached;
    }
    const rows = layout.wrapLabel(helpers, text, width, { first, rest });
    entries.set(key, rows);
    while (entries.size > max) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
    return rows;
  };
}

function fit(helpers, text, width) {
  const clean = String(text).split("\n")[0] ?? "";
  if (measure(helpers, clean) <= width) return clean;
  try {
    if (helpers && typeof helpers.truncateToWidth === "function") {
      const cut = helpers.truncateToWidth(clean, width, "…");
      if (typeof cut === "string") return cut;
    }
  } catch {
    // Fall through to the plain slice.
  }
  const chars = [...clean];
  return chars.length > width ? chars.slice(0, Math.max(0, width - 1)).join("") + "…" : clean;
}

function pad(helpers, text, width) {
  const clipped = fit(helpers, text, width);
  return clipped + " ".repeat(Math.max(0, width - measure(helpers, clipped)));
}

// A row that carries its main text on the left and a value on the right edge
// (the scroll position shares the search row). The value is dropped
// rather than allowed to crowd the left text out when the row is too narrow —
// Outranks it, so the Search widget and its page marker always survive.
function withRight(helpers, left, right, width) {
  if (right === "") return pad(helpers, left, width);
  const room = width - measure(helpers, right) - 2;
  if (room < 8) return pad(helpers, left, width);
  if (measure(helpers, left) > room) return pad(helpers, left, width);
  const head = fit(helpers, left, room);
  const gap = Math.max(1, width - measure(helpers, head) - measure(helpers, right));
  return `${head}${" ".repeat(gap)}${right}`;
}

// A key legend stays on ONE row. The full text is used while it fits;
// otherwise the legend compacts to its short tokens and then drops its
// lowest-priority keys (display order never changes, and no token carries a
// newline), so it never wraps onto a second row. The caller still pads, which
// keeps the row cell-exact if a single token is wider than the pane. The
// compaction and the role painting live in lib/shared/tui-paint.ts, so the
// painted row and the measured one can never disagree.

function keyMatches(helpers, data, names) {
  for (const name of names) {
    try {
      if (helpers && typeof helpers.matchesKey === "function" && helpers.matchesKey(data, name))
        return true;
    } catch {
      // A throwing matcher never matches; the raw fallback below decides.
    }
  }
  if (typeof data === "string" && data.length > 0) {
    for (const name of names) {
      const raw = RAW_KEY_BYTES[String(name).toLowerCase()];
      if (raw && raw.includes(data)) return true;
    }
  }
  // A host that classifies the raw bytes can still resolve the same name
  // through its public parser, which is why the parser is consulted before the
  // plain string comparison: a host may name one byte `pageDown` while another
  // spells it `pagedown`.
  let parsed = null;
  try {
    if (helpers && typeof helpers.parseKey === "function") parsed = helpers.parseKey(data);
  } catch {
    // A throwing parser falls through to the plain comparison.
  }
  if (
    typeof parsed === "string" &&
    parsed.length > 0 &&
    names.some((name) => sameKeyName(parsed, name))
  )
    return true;
  const text = typeof data === "string" ? data : (data && (data.name || data.key)) || "";
  return names.some((name) => sameKeyName(text, name));
}

// Key ids are loose about case because hosts spell them differently
// (`pageDown` vs `pagedown`); only a shifted letter whose unshifted twin is a
// live binding (`J` next to `j`) stays case-sensitive.
function sameKeyName(left, right) {
  const a = String(left);
  const b = String(right);
  if (a === b) return true;
  const shiftedLetter = (text) => text.length === 1 && text >= "A" && text <= "Z";
  if (shiftedLetter(a) && !shiftedLetter(b) && SHIFTED_TWINS.has(b.toLowerCase())) return false;
  return a.toLowerCase() === b.toLowerCase();
}

function isKeyRelease(helpers, data) {
  try {
    if (helpers && typeof helpers.isKeyRelease === "function")
      return helpers.isKeyRelease(data) === true;
  } catch {
    // A throwing classifier never releases; normal handling follows.
  }
  return false;
}

// Case-insensitive alphabetical order by display name, with the raw name
// as the deterministic tie-break for names that differ only in case. Plain
// code-unit comparison, never `localeCompare`: the painted order must not
// change with the host locale.
function compareByName(left, right) {
  const a = String((left && left.name) || "");
  const b = String((right && right.name) || "");
  const folded = a.toLowerCase();
  const other = b.toLowerCase();
  if (folded !== other) return folded < other ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// The grouped model's own vocabulary. A document names its absolute
// location `docPath` (the shape lib/odd-panel/odd-group.ts returns) or `path` (the shape
// every existing caller and this view already used), so ONE accessor reads
// either and identity is always that location — only two same-named documents
// from different checkouts are told apart by it.
function documentLocation(docEntry) {
  if (!docEntry || typeof docEntry !== "object") return undefined;
  if (typeof docEntry.path === "string" && docEntry.path.length > 0) return docEntry.path;
  if (typeof docEntry.docPath === "string" && docEntry.docPath.length > 0) return docEntry.docPath;
  return undefined;
}

function documentKey(docEntry) {
  if (!docEntry) return null;
  const location = documentLocation(docEntry);
  if (location !== undefined) return location;
  return typeof docEntry.name === "string" ? docEntry.name : null;
}

function documentName(docEntry) {
  if (!docEntry || typeof docEntry !== "object") return "";
  if (typeof docEntry.name === "string" && docEntry.name.length > 0) return docEntry.name;
  const location = documentLocation(docEntry);
  if (location === undefined) return "";
  const base = location.slice(location.lastIndexOf("/") + 1);
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

// A grouped document keeps every field the model carries (status, mtimeMs) and
// gains the `path` this view's list, opener and reader already agree on, so the
// newer `docPath` spelling never needs a second code path here.
function normalizeGroupDoc(raw) {
  if (!raw || typeof raw !== "object") return null;
  const location = documentLocation(raw);
  const name = documentName(raw);
  if (location === undefined && name === "") return null;
  return location === undefined ? { ...raw, name } : { ...raw, name, path: location };
}

function checkoutGroupName(group) {
  if (typeof group.checkoutName === "string" && group.checkoutName.length > 0)
    return group.checkoutName;
  const root = typeof group.checkoutRoot === "string" ? group.checkoutRoot.replace(/\/+$/, "") : "";
  if (root !== "") return root.slice(root.lastIndexOf("/") + 1);
  return group.isMain === true ? "main" : "";
}

function normalizeGroups(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const list = Array.isArray(entry.docs) ? entry.docs.map(normalizeGroupDoc).filter(Boolean) : [];
    out.push({
      checkoutName: checkoutGroupName(entry),
      checkoutRoot: typeof entry.checkoutRoot === "string" ? entry.checkoutRoot : "",
      isMain: entry.isMain === true,
      docs: list,
    });
  }
  return out;
}

// A vanished document is a GONE state, never a raw path error: a caller that
// already tried its Git-object fallback (or any ENOENT answer) is normalized
// here so the pane paints a neutral line and the entry can be dropped on the
// next listing instead of showing `unreadable: ENOENT … '<path>'` forever.
function isMissingLoadError(error) {
  return typeof error === "string" && /(?:ENOENT|no such file)/i.test(error);
}

function normalizeLoad(result) {
  if (!result || typeof result !== "object") return { ok: false, error: "document unreadable" };
  if (result.ok === true && typeof result.text === "string") return { ok: true, text: result.text };
  if (result.ok === false) {
    const error = String(result.error || "document unreadable");
    if (result.gone === true || isMissingLoadError(error))
      return { ok: false, error: "gone", gone: true };
    return { ok: false, error };
  }
  return { ok: false, error: "document unreadable" };
}

// What a caller may hand `createOddView`. Every seam answers through a runtime
// guard below (an unreadable document, a missing opener), so the answers stay
// `unknown` and are narrowed where they are read; `groups`, `docs` and
// `initialDoc` are the caller's own model and are normalized before use.
interface OddViewOptions {
  helpers?: unknown;
  theme?: unknown;
  rowsAvailable?: (() => number) | null;
  requestRender?: (() => unknown) | null;
  done?: ((result: null) => unknown) | null;
  loadDoc?: ((entry: unknown, key: string) => unknown) | null;
  reloadDocs?: (() => unknown) | null;
  openExternal?: ((target: string) => unknown) | null;
  groups?: unknown;
  onToggleAll?: ((all: boolean) => unknown) | null;
  docs?: unknown;
  initialDoc?: unknown;
  loading?: unknown;
  initialAll?: unknown;
  assigned?: unknown;
  saveAssignment?: unknown;
  assignmentEnabled?: unknown;
}

function createOddView(options: OddViewOptions = {}) {
  const {
    helpers = null,
    theme = null,
    rowsAvailable = null,
    requestRender = null,
    done = null,
    loadDoc = null,
    reloadDocs = null,
    openExternal = null,
  } = options;
  // `options.assigned`, `options.saveAssignment` and
  // `options.assignmentEnabled` are deliberately not read: the association
  // belongs to the worktree detail, and this view stays read-only.
  // The grouped model belongs to the caller, the mode belongs to
  // this view, and the two meet ONE way — `onToggleAll` reports a mode change so
  // the caller can reload the groups (this view never runs git).
  let groups = normalizeGroups(options.groups);
  // TWO modes, and they are not the same value while a reload is in
  // flight. `requestedAll` is the mode the reader asked for — every `a` press
  // flips it, so the second press returns to where the first started, and a press
  // whose load FAILS returns it to the value it held before that press — while
  // the mode of the data last APPLIED is the only thing the
  // footer may name: while a git read is pending the frame still draws the older
  // listing, so a hint describing the request would describe the wrong rows.
  // The request is also readable (`requestedAll()` on the returned
  // surface) so the caller reloads `r` in the scope the reader is really in — one
  // owner for the request, one for the applied mode, no third copy to drift.
  // The panel always lists every worktree; the old session-only scope toggle is gone.
  // The initial mount may paint before the asynchronous discovery answers;
  // the view then shows a loading state instead of claiming an empty checkout.
  let loadingState = options.loading === true;
  // A target handed to the command is resolved against the listing. When the
  // listing arrives asynchronously after mount, the request waits here and the
  // focused row is chosen once the document is present.
  let pendingInitial =
    typeof options.initialDoc === "string" && options.initialDoc.length > 0
      ? options.initialDoc
      : null;
  let docs = Array.isArray(options.docs) ? options.docs.slice() : [];
  const entries = new Map();
  const state = {
    index: 0,
    scroll: 0,
    query: "",
    searching: false,
    listStart: 0,
    order: ORDER.RECENT,
  };
  let openError = null;
  // 'idle' | 'reloaded' | 'failed' — the outcome of the last `r` press.
  let bodyRows = 1;
  // The per-instance document-name memo (see createLabelRows).
  const labelRows = createLabelRows(helpers);
  // The list pane width of the last frame, so a key press pages against the
  // layout the reader is actually looking at.
  let listWidthCache = DEFAULT_LIST_WIDTH;

  // The title is the viewer and the count, nothing more. The
  // checkout/branch identity is not repeated here (it is the session's own
  // checkout) and neither is the selected document — that rides the status
  // row next to the preview. `checkoutName` stays accepted for the existing
  // callers but is deliberately not rendered. The two parts are
  // separate tokens so the header can paint the viewer with the theme's
  // secondary title role and the count muted; `titleText` joins them for the
  // plain fallback line.
  const TITLE_NAME = "✎ Odd";

  function titleParts() {
    return { name: TITLE_NAME, count: `${documentCount()} documents` };
  }

  function titleText() {
    const parts = titleParts();
    return `${parts.name} · ${parts.count}`;
  }

  // The number the frame reports — every document the flat listing draws,
  // which IS the number of rows. A live query narrows the ROWS, never this count.
  function documentCount() {
    return allRows().length;
  }

  // The ONE flat listing the panel draws, or null without a grouped model.
  // The caller's elected groups are handed to `lib/odd-panel/odd-listing.ts` — the same module
  // the degraded `/odd` menu reads — so every row keeps the label it derives, tells
  // which checkout holds it (`checkout`) and is ordered by the module's ONE
  // comparator: the most recently created or modified document first, then the name,
  // then the checkout, all code units. Memoized per model, so a repaint never
  // re-lists the groups it already listed.
  let listedSource = null;
  let listedRows = [];
  function listingOf() {
    if (!groups) return null;
    if (listedSource === groups) return listedRows;
    const rows = [];
    for (const group of oddListing.buildListing({ groups }).groups) {
      for (const entry of group.entries) rows.push(entry);
    }
    listedRows = rows.sort(oddListing.compareEntries);
    listedSource = groups;
    return listedRows;
  }

  // The documents this view lists: the flat listing of the grouped model, or the
  // caller's own `docs` when it handed no groups (the panel of before this unit).
  function allRows() {
    const listed = listingOf();
    return listed === null ? docs : listed;
  }

  // The visible list: the filter narrows by document name
  // (case-insensitive substring), exactly like the issues viewer keeps its
  // query after leaving the box — selection indexes into this list. The
  // ACTIVE order decides the sequence of the filtered rows; the recency order
  // is whatever the loader returned, so this view only ever sorts a copy.
  function filterAndOrder(list) {
    const terms = state.query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 0);
    const matched =
      terms.length === 0
        ? list
        : list.filter((docEntry) => {
            const name = String((docEntry && docEntry.name) || "").toLowerCase();
            return terms.every((term) => name.includes(term));
          });
    if (state.order !== ORDER.NAME) return matched;
    return matched.slice().sort(compareByName);
  }

  // The filtered/sorted sequence is memoized on the listing's identity plus
  // the query and order, so a repaint or a key press that touches neither
  // never re-filters or re-sorts the whole listing. A new listing array
  // (applyDocs/applyGroups hand over a fresh model) is a new identity and
  // recomputes.
  let shownSource = null;
  let shownQuery = null;
  let shownOrder = null;
  let shownRows = null;
  function shown() {
    const list = allRows();
    if (
      shownRows !== null &&
      shownSource === list &&
      shownQuery === state.query &&
      shownOrder === state.order
    )
      return shownRows;
    const rows = filterAndOrder(list);
    shownSource = list;
    shownQuery = state.query;
    shownOrder = state.order;
    shownRows = rows;
    return rows;
  }

  // The rows one document paints across the FULL pane width: the name (with
  // any duplicate-name disambiguator the listing baked into its label) wraps
  // within the pane, and `pad`/`fit` keep a too-wide row to the pane's own
  // ellipsis. No origin cell is reserved any more — the focused document's
  // origin rides the preview header (see statsHeader).
  function rowLines(docEntry, width, first) {
    return labelRows(rowLabel(docEntry), width, first, "  ");
  }

  // Where the focused document lives, for the preview header: its `origin`
  // (the registry display_name, `main`, or a closed workspace's label) wins
  // over the listing's `checkout` (the branch/worktree name). Empty when the
  // entry carries neither, and the header then omits the segment.
  function workspaceLabel(docEntry) {
    if (!docEntry || typeof docEntry !== "object") return "";
    if (typeof docEntry.origin === "string" && docEntry.origin.length > 0) return docEntry.origin;
    return typeof docEntry.checkout === "string" ? docEntry.checkout : "";
  }

  // What a document's row paints. It reads the name without extension or
  // path, exactly as the flat listing always has — unless the listing handed a LABEL
  // over with it, in which case that label is what the row reads. `lib/odd-panel/odd-listing.ts`
  // derives those labels once, for the panel and the menu alike, so the two surfaces
  // can never disagree about what a document is called.
  function rowLabel(docEntry) {
    const label = docEntry && docEntry.label;
    if (typeof label === "string" && label.length > 0) return label;
    return String((docEntry && docEntry.name) || "");
  }

  // Find a document in the listing by its absolute location first and by
  // the name the list paints second.
  function locateDocument(request) {
    if (typeof request !== "string" || request.length === 0) return null;
    const list = allRows();
    const byLocation = list.find((docEntry) => docEntry && documentLocation(docEntry) === request);
    if (byLocation) return byLocation;
    const byName = list.find((docEntry) => docEntry && String(docEntry.name || "") === request);
    return byName || null;
  }

  function rowOfDoc(key) {
    if (key === null) return -1;
    return shown().findIndex((docEntry) => documentKey(docEntry) === key);
  }

  // The requested document becomes the selection inside the ONE flat
  // listing, before the mount load, so the first frame carries its body and its
  // highlighted row. With no request (or an unknown one) the newest row is the
  // selection.
  function mountIndex(request) {
    const located = locateDocument(request);
    if (located) {
      const at = rowOfDoc(documentKey(located));
      if (at >= 0) return at;
    }
    return 0;
  }

  // The host's row budget. `render` is the ONLY caller: one sample per frame, so
  // the body it paints and the scroll it clamps both measure the same viewport
  // even when the source answers differently twice in a row.
  function availableRows() {
    try {
      if (typeof rowsAvailable === "function") {
        const value = Math.floor(rowsAvailable());
        if (Number.isFinite(value) && value > 0) return value;
      }
    } catch {
      // A hostile rows source never breaks the view.
    }
    return 24;
  }

  function repaint() {
    try {
      if (typeof requestRender === "function") requestRender();
    } catch {
      // A repaint failure never breaks navigation.
    }
  }

  function current() {
    return shown()[state.index] || null;
  }

  function renderLines(entry, text, width) {
    entry.lines = renderOddMarkdown(text, {
      width,
      paint: (role, value) => paint(theme, role, value),
      emphasis: (value) => emphasize(theme, value),
      measure: (value) => measure(helpers, value),
    });
    entry.text = text;
    entry.width = width;
    entry.stats = oddDocumentStats(text);
  }

  function statsHeader(stats, workspace) {
    const parts = [
      palette.label(theme, "tasks"),
      " ",
      palette.value(theme, stats.tasks),
      palette.label(theme, " · specs "),
      palette.value(theme, String(stats.specs)),
      palette.label(theme, " · log "),
      palette.value(theme, String(stats.logs)),
    ];
    // The focused document's workspace rides right after the counts; a very
    // long label is left to the caller's existing header fit (withRight/pad).
    if (typeof workspace === "string" && workspace !== "") {
      parts.push(palette.label(theme, " · workspace: "), palette.value(theme, workspace));
    }
    return parts.join("");
  }

  /** Fixed header numbers of one ODD: task completion, specs, and log requests. */
  function oddDocumentStats(text) {
    const parsed = parseOddDocument(String(text ?? ""));
    return {
      tasks: formatOddTaskCounter(parsed.progress),
      specs: parsed.specs.length,
      logs: parsed.logs.length,
    };
  }

  // Gone entries ask the caller to reload the listing ONCE per key (bounded,
  // so a listing that keeps naming the same vanished path cannot reload in a
  // loop). A later applied listing prunes the cached gone entry, so selecting
  // the document again revalidates instead of replaying the cached failure.
  const goneReloads = new Map();
  const GONE_RELOAD_LIMIT = 2;
  function noteGone(key) {
    const count = goneReloads.get(key) || 0;
    if (count >= GONE_RELOAD_LIMIT || typeof reloadDocs !== "function") return;
    goneReloads.set(key, count + 1);
    try {
      const pending = reloadDocs();
      if (pending && typeof pending.then === "function") pending.catch(() => {});
    } catch {
      // A reload that throws leaves the neutral gone state in place.
    }
  }

  function pruneGoneEntries(keys) {
    for (const [key, cached] of entries) {
      if (!cached || cached.gone !== true) continue;
      // Still listed: drop the cached failure so the next selection re-reads.
      // No longer listed: drop it with its row.
      entries.delete(key);
      void keys;
    }
  }

  // Evict least recently used entries down to the cap. The displayed
  // document is never evicted: dropping it would force a re-read (and a
  // width reflow) of the body on screen.
  function trimEntries() {
    const displayed = current();
    const protectedKeys = new Set();
    if (displayed) {
      const byKey = documentKey(displayed);
      if (byKey !== null) protectedKeys.add(byKey);
      const byPath = displayed.path || displayed.name;
      if (byPath) protectedKeys.add(byPath);
    }
    while (entries.size > MAX_RETAINED_DOCUMENTS) {
      let evicted = false;
      for (const candidate of entries.keys()) {
        if (protectedKeys.has(candidate)) continue;
        entries.delete(candidate);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  }

  // One read per retained document per view: the entry keeps its text and
  // rendered lines, so re-selecting a retained document never re-reads or
  // blocks a frame. Access refreshes recency, so the Map order is the LRU
  // order trimEntries evicts from.
  function ensureEntry(docEntry) {
    if (!docEntry) return null;
    const key = docEntry.path || docEntry.name;
    let entry = entries.get(key);
    if (entry) {
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    }
    entry = { status: "loading", lines: [], text: "", width: 0, stats: null };
    entries.set(key, entry);
    trimEntries();
    if (typeof loadDoc !== "function") {
      entry.status = "error";
      entry.error = "document unreadable";
      return entry;
    }
    let pending = null;
    try {
      pending = loadDoc(docEntry, key);
    } catch (err) {
      entry.status = "error";
      entry.error = (err && err.message) || "document unreadable";
      return entry;
    }
    const settle = (result) => {
      const normalized = normalizeLoad(result);
      if (normalized.ok) {
        entry.status = "ready";
        entry.gone = false;
        goneReloads.delete(key);
        renderLines(entry, normalized.text, entry.width || MIN_WIDTH);
      } else if (normalized.gone === true) {
        entry.status = "error";
        entry.gone = true;
        entry.error = "gone";
        repaint();
        noteGone(key);
        return;
      } else {
        entry.status = "error";
        entry.error = normalized.error;
      }
      repaint();
    };
    // A synchronous reader (this package reads a local file) settles before
    // the next frame, so selecting a document never shows a placeholder for
    // a read that already finished.
    if (pending && typeof pending.then === "function") {
      pending.then(settle).catch((err) => {
        entry.status = "error";
        entry.error = (err && err.message) || "document unreadable";
        repaint();
      });
    } else {
      settle(pending);
    }
    return entry;
  }

  // The budget is the body this view PAINTED (`bodyRows`), never a second live
  // read of the host's row source: that source can answer differently twice inside
  // one frame, so a second sample would clamp the reader against a viewport no
  // frame ever drew and hide the end of the document. `render` sets bodyRows
  // from its own single sample before clamping, so a key press that lands before
  // the first frame or after a resize still clamps against the viewport on screen.
  function clampScroll() {
    const entry = current() ? ensureEntry(current()) : null;
    const total = entry && entry.status === "ready" ? entry.lines.length : 0;
    const max = Math.max(0, total - Math.max(1, bodyRows));
    if (state.scroll > max) state.scroll = max;
    if (state.scroll < 0) state.scroll = 0;
  }

  // One place moves the document window, so every input path (keyboard,
  // wheel event, wheel bytes) clamps and repaints identically and none of
  // them writes or reads outside the view.
  function scrollBy(delta) {
    if (!Number.isFinite(delta) || delta === 0) return;
    state.scroll += delta;
    clampScroll();
    repaint();
  }

  // The host delivers a wheel notch as a TuiMouseEvent (type `wheel`, a
  // signed `wheelDelta`). The preview is the reading surface, so the wheel
  // moves it from anywhere in the frame and never touches the list
  // selection. Only the wheel is consumed; other events stay unhandled so
  // the host keeps its own mouse behavior.
  function handleMouse(event) {
    if (!event || event.type !== "wheel") return undefined;
    const delta = Number(event.wheelDelta);
    if (!Number.isFinite(delta) || delta === 0) return undefined;
    scrollBy(delta);
    return { handled: true, render: true };
  }

  // The list is ONE continuous window whose capacity follows the rows each
  // wrapped name actually needs, never a fixed document count. (The older "para
  // odd igual, si son muchas igual se pagina" page marker went with the pager.)
  function listCosts() {
    return shown().map((docEntry) => rowLines(docEntry, listWidthCache, "▸ ").length);
  }

  // The window the list paints: bounded by the body budget and always holding
  // the focused document.
  function listWindow() {
    return layout.scrollWindow(listCosts(), {
      budget: Math.max(1, bodyRows),
      index: state.index,
      start: state.listStart,
    });
  }

  // The order token names the ACTIVE order, so the ONE footer row says
  // which sequence the list is in as well as which key flips it. It is built
  // per frame (the order changes) and keeps the key/description split the rest
  // of the palette uses: `s` is the key run, ` sort: …` its description.
  function orderKey() {
    return {
      key: ORDER_KEY,
      text: `${ORDER_KEY} sort: ${state.order === ORDER.NAME ? "name" : "recent"}`,
      short: ORDER_KEY,
      priority: 50,
    };
  }

  // The reader legend is the static keys plus the scroll hints the shared
  // binding helper says this terminal can actually deliver.
  //
  // The document pane's hints — the page pair, the half-page pair and the
  // printable fallback — all scroll the SAME target, so they collapse into the
  // ONE token that says so ("ctrl+j/k scroll"). Only the HINT collapses: the
  // handler keeps resolving every one of those keys, so no binding is lost with
  // its alias.
  function contentKeys() {
    const documentScroll = palette.scrollHint(scrollKeys.previewScrollKeys(), "scroll");
    const [selectKey, searchKey, ...actionKeys] = CONTENT_KEYS;
    return [selectKey, documentScroll, orderKey(), searchKey, ...actionKeys].filter(
      (entry) => entry !== null && entry !== undefined,
    );
  }

  // ←/→ scroll the list a screenful. There is no page to move to, so the
  // window simply moves over the one list and the focused document follows it
  // into the new screen when it scrolled out of view.
  function scrollList(step) {
    const costs = listCosts();
    if (costs.length === 0) return;
    const budget = Math.max(1, bodyRows);
    const target = layout.shiftWindow(costs, { budget, start: state.listStart, step });
    if (target === state.listStart) return;
    state.listStart = target;
    const win = layout.scrollWindow(costs, { budget, index: target, start: target });
    state.listStart = win.start;
    if (state.index < win.start || state.index >= win.end) {
      state.index = win.start;
      state.scroll = 0;
      ensureEntry(current());
    }
    repaint();
  }

  // The focused document is remembered by IDENTITY and re-found in
  // the listing that replaced the old one, so a reload can never silently drop the
  // document being read. The window re-anchors on its new position.
  function reanchor(focusedKey) {
    if (focusedKey !== null) {
      const at = rowOfDoc(focusedKey);
      if (at >= 0) state.index = at;
    }
    const rows = shown();
    state.index = Math.max(0, Math.min(state.index, Math.max(0, rows.length - 1)));
    const win = layout.scrollWindow(listCosts(), {
      budget: Math.max(1, bodyRows),
      index: state.index,
      start: 0,
    });
    state.listStart = win.start;
    ensureEntry(current());
  }

  // `s` alternates the loader's recency order with a case-insensitive
  // alphabetical one. The focused document is remembered by identity and
  // re-found in the new sequence, so the reader keeps reading the SAME document
  // instead of whatever lands at the old index; the document's own reading
  // position is untouched, because it is still the same document. The list
  // window is re-anchored on the new position so the focus is painted even when
  // its alphabetical place is far from the old one.
  function toggleOrder() {
    const focused = current();
    const focusedKey = focused ? documentKey(focused) : null;
    state.order = state.order === ORDER.NAME ? ORDER.RECENT : ORDER.NAME;
    reanchor(focusedKey);
    repaint();
  }

  function render(width) {
    const w = typeof width === "number" && Number.isFinite(width) ? Math.floor(width) : 0;
    if (w <= 0) return [];
    const height = availableRows();
    const title = titleText();
    if (w < MIN_WIDTH || height < 4) {
      return [pad(helpers, fit(helpers, `${title} — enlarge the terminal`, w), w)].slice(
        0,
        Math.max(1, Math.min(height, 1)),
      );
    }
    const rows = shown();
    if (state.index >= rows.length) state.index = Math.max(0, rows.length - 1);
    // The odd list share owns this geometry: the rows carry only names now,
    // so the list stays narrow and the reading pane gets the room.
    // CARD_PADDING covers the frame's own `│ ` and ` │` cells, so this inner
    // width fills the terminal exactly: the right border belongs in the last
    // cell — no trailing slack, corners and edges stay aligned.
    const inner = layout.innerWidth(w);
    const panes = layout.paneWidths(inner, { listShare: ODD_LIST_SHARE });
    const listWidth = panes.left;
    listWidthCache = listWidth;
    const rightWidth = panes.right;
    // The fixed chrome is reserved FIRST — top rule, search row, the ONE
    // footer legend and the bottom rule — and whatever rows remain is the
    // body, so page capacity is the real viewport height, not a guessed 20.
    bodyRows = Math.max(1, height - 4);
    const docEntry = current();
    const entry = docEntry ? ensureEntry(docEntry) : null;
    // The document reflows to the pane width: a resize re-renders it rather
    // than clipping an earlier, wider layout.
    if (entry && entry.status === "ready" && entry.width !== rightWidth) {
      renderLines(entry, entry.text, rightWidth);
    }
    clampScroll();
    const totalLines = entry && entry.status === "ready" ? entry.lines.length : 0;
    const statsRow =
      entry && entry.status === "ready" && entry.stats
        ? statsHeader(entry.stats, workspaceLabel(docEntry))
        : "";
    // The stats row now rides the search row (right side of the `│` divider), so the body keeps
    // every row for the list and the document.
    const docRows = Math.max(1, bodyRows);
    const border = (text) => paint(theme, "border", text);
    const divider = border("│");
    const lines = [];
    // The header uses the palette — the title takes the theme's
    // `dim` title role (bold), the `·` separator is the dim label role —
    // while the COUNT alone is muted, so a number never competes with the title
    // for attention and the title never competes with the accent a button owns.
    const parts = titleParts();
    const topLeft = `${border("╭─")} ${palette.title(theme, parts.name)}${palette.label(theme, " · ")}${palette.count(theme, parts.count)} `;
    // No top-right `esc` text (the /changes frame has none) — the corner
    // and the right border stay in the terminal's last cell.
    const topRight = border("─╮");
    lines.push(
      `${topLeft}${border("─".repeat(Math.max(0, w - measure(helpers, topLeft) - measure(helpers, topRight))))}${topRight}`,
    );

    // One row carries the search widget and the reading position. The key that opens the box
    // lives in the footer, never in this row, and the row has no page marker: the `›` prompt
    // and the idle `Search` label paint the dim LABEL role while a live query is the VALUE
    // role, in and out of the box.
    const searchText = state.searching
      ? `${palette.label(theme, "› ")}${palette.value(theme, `${state.query}█`)}`
      : state.query
        ? `${palette.label(theme, "› ")}${palette.value(theme, state.query)}`
        : `${palette.label(theme, "› ")}${palette.label(theme, "Search")}`;
    // The reading position of an open document keeps the right edge.
    //
    // The position names how
    // far this screen reaches against the document total. The old
    // `start-end/total` range restated the window's first line — always the line
    // just above the pane, and `1` at the top — so the useful number is kept and
    // the redundant one dropped.
    const visibleThrough = Math.min(totalLines, Math.max(0, state.scroll) + Math.max(1, docRows));
    const scrollMark = totalLines > 0 ? `${visibleThrough}/${totalLines}` : "";
    // Search lives in the left pane and stops at the `│` divider: the query is clipped to that
    // width, and the right side carries the document stats and reading position.
    const searchCell = fit(helpers, searchText, listWidth);
    const rightHeader = docEntry ? withRight(helpers, statsRow, scrollMark, rightWidth) : "";
    lines.push(
      `${border("│")} ${pad(helpers, searchCell, listWidth)} ${divider} ${pad(helpers, fit(helpers, rightHeader, rightWidth), rightWidth)} ${border("│")}`,
    );

    const listLines = [];
    if (loadingState && documentCount() === 0) {
      listLines.push(paint(theme, "muted", "loading…"));
    } else if (documentCount() === 0) {
      listLines.push(paint(theme, "muted", EMPTY_LIST));
      listLines.push(paint(theme, "dim", EMPTY_HINT));
    } else if (rows.length === 0) {
      listLines.push(paint(theme, "muted", "(no matches)"));
    } else {
      // Each row wraps over the rows it needs — at spaces and at its
      // own hyphens — and the ONE window paints the rows whose wrapped lines fit
      // the body budget, keeping the focused row inside it.
      const win = listWindow();
      state.listStart = win.start;
      for (let at = win.start; at < win.end; at += 1) {
        const docEntry = rows[at];
        if (!docEntry) continue;
        const focused = at === state.index;
        // The name wraps across the full pane width; no origin cell rides
        // the row any more (the focused document's origin is in the header).
        const wrapped = rowLines(docEntry, listWidth, focused ? "▸ " : "  ");
        for (let line = 0; line < wrapped.length; line += 1) {
          listLines.push(highlight(theme, pad(helpers, wrapped[line], listWidth), focused));
        }
      }
    }
    const contentLines = [];
    if (!docEntry) {
      if (loadingState && documentCount() === 0) {
        contentLines.push(paint(theme, "muted", "loading…"));
      } else if (documentCount() === 0) {
        contentLines.push(paint(theme, "muted", EMPTY_LIST));
        contentLines.push(paint(theme, "dim", EMPTY_HINT));
      } else {
        contentLines.push(
          fit(
            helpers,
            paint(theme, "muted", `(no matches for filter "${state.query}")`),
            rightWidth,
          ),
        );
      }
    } else if (entry.status === "error" && entry.gone === true) {
      contentLines.push(paint(theme, "muted", "(no longer available)"));
    } else if (entry.status === "error") {
      contentLines.push(paint(theme, "error", `unreadable: ${entry.error}`));
    } else if (entry.status === "ready" && entry.lines.length === 0) {
      contentLines.push(paint(theme, "muted", "(empty document)"));
    } else if (entry.status === "ready") {
      contentLines.push(...entry.lines.slice(state.scroll, state.scroll + docRows));
    } else {
      contentLines.push(paint(theme, "muted", "loading…"));
    }
    // A failed open is shown, never claimed as success: the error rides
    // above the document so the untouched selection it explains stays visible.
    if (openError) {
      contentLines.unshift(paint(theme, "error", `open failed: ${openError}`));
    }
    for (let row = 0; row < bodyRows; row += 1) {
      const left = pad(helpers, listLines[row] ?? "", listWidth);
      const right = pad(helpers, contentLines[row] ?? "", rightWidth);
      lines.push(`${border("│")} ${left} ${divider} ${right} ${border("│")}`);
    }
    lines.push(
      `${border("│")} ${pad(
        helpers,
        palette.legendRow(theme, state.searching ? SEARCH_KEYS : contentKeys(), inner, (text) =>
          measure(helpers, text),
        ),
        inner,
      )} ${border("│")}`,
    );
    lines.push(border(`╰${"─".repeat(Math.max(0, w - 2))}╯`));
    return lines.map((line) => pad(helpers, line, w));
  }

  function selectNext(step) {
    const rows = shown();
    if (rows.length === 0) return;
    state.index = (state.index + step + rows.length) % rows.length;
    state.scroll = 0;
    ensureEntry(current());
    repaint();
  }

  // The `T`/`/` name filter (same behaviour as
  // the wizard's search box and the issues viewer): typing narrows the
  // list live, Backspace edits, Enter/Esc leaves the box with the filter
  // kept. Anything else is ignored while filtering.
  function handleSearchInput(data) {
    if (keyMatches(helpers, data, ["enter", "return"])) {
      state.searching = false;
      state.index = 0;
      state.listStart = 0;
      state.scroll = 0;
      repaint();
      return true;
    }
    if (keyMatches(helpers, data, ["escape"])) {
      state.searching = false;
      state.index = 0;
      state.listStart = 0;
      repaint();
      return true;
    }
    if (keyMatches(helpers, data, ["backspace"])) {
      state.query = state.query.slice(0, -1);
      state.index = 0;
      state.listStart = 0;
      state.scroll = 0;
      repaint();
      return true;
    }
    // Delete clears the WHOLE query while the search input is active;
    // Backspace above keeps deleting one character. The box stays open so a
    // new query needs no extra keypress.
    if (keyMatches(helpers, data, ["delete"])) {
      state.query = "";
      state.index = 0;
      state.listStart = 0;
      state.scroll = 0;
      repaint();
      return true;
    }
    const typed = typeof data === "string" ? data : (data && (data.name || data.key)) || "";
    if (typeof typed === "string" && [...typed].length === 1) {
      state.query += typed;
      state.index = 0;
      state.listStart = 0;
      state.scroll = 0;
      repaint();
      return true;
    }
    return false;
  }

  function handleInput(data) {
    if (isKeyRelease(helpers, data)) return;
    // The wheel can also arrive as raw SGR/X10 bytes on hosts that do not
    // dispatch mouse events: both paths scroll the preview, never the list.
    const wheel = wheelDeltaFromInput(data);
    if (wheel !== undefined) {
      scrollBy(wheel);
      return;
    }
    // While filtering, only the search keys answer: Enter/Esc leaves the
    // box with the filter kept, typing narrows live. Everything else —
    // arrows, toggles, `o` — is ignored until the box is left.
    if (state.searching) {
      if (handleSearchInput(data)) return;
      return;
    }
    // The shared binding helper owns the preview scroll keys, so this
    // handler and the footer legend can never disagree about which pair is
    // live. ctrl+j/k page wherever the host reports them apart from Enter,
    // ctrl+shift+j/k and the printable J/K are working alternates, ctrl+d/u
    // keep their half-page step, and bare LF/ctrl+j is not a scroll key — a
    // legacy terminal sends it for Enter too.
    const scrollAction = scrollKeys.resolveScrollAction(helpers, data);
    if (scrollAction) {
      const page = Math.max(1, bodyRows - 1);
      const halved =
        scrollAction === scrollKeys.ACTIONS.HALF_DOWN ||
        scrollAction === scrollKeys.ACTIONS.HALF_UP;
      const step = halved ? Math.max(1, Math.floor(page / 2)) : page;
      const down =
        scrollAction === scrollKeys.ACTIONS.PAGE_DOWN ||
        scrollAction === scrollKeys.ACTIONS.HALF_DOWN;
      scrollBy(down ? step : -step);
      return;
    }
    // Enter on a document is today's no-op — a document opens by being
    // selected, and the list has no group to fold any more.
    if (keyMatches(helpers, data, ["enter", "return"])) {
      return;
    }
    if (keyMatches(helpers, data, ["escape", "ctrl+c", "q"])) {
      if (typeof done === "function") done(null);
      return;
    }
    // `t`/`T` or `/` opens the name filter on the current query, for editing.
    if (keyMatches(helpers, data, ["t", "T", "/"])) {
      state.searching = true;
      repaint();
      return;
    }
    // `s` alternates the list order (recency ↔ alphabetical). The filter
    // box returns above, so the letter stays a query character while it is
    // open — the order never flips under someone typing.
    if (keyMatches(helpers, data, [ORDER_KEY])) {
      toggleOrder();
      return;
    }
    // `o` opens the focused document outside Pi through $VISUAL/$EDITOR:
    // the injected opener reports honestly, so a missing editor or a
    // failed spawn shows its error instead of failing silently.
    if (keyMatches(helpers, data, ["o"])) {
      const focused = current();
      if (!focused) return;
      if (typeof openExternal !== "function") {
        openError = "the viewer has no external opener";
        repaint();
        return;
      }
      const target =
        typeof focused.path === "string" && focused.path.length > 0 ? focused.path : focused.name;
      let result = null;
      try {
        result = openExternal(target);
      } catch (err) {
        result = { ok: false, error: (err && err.message) || "open failed" };
      }
      Promise.resolve(result)
        .then((settled) => {
          if (settled && settled.ok === true) openError = null;
          else openError = (settled && settled.error) || "open failed";
          repaint();
        })
        .catch((err) => {
          openError = (err && err.message) || "open failed";
          repaint();
        });
      return;
    }
    if (keyMatches(helpers, data, ["down", "j"])) {
      selectNext(1);
      return;
    }
    if (keyMatches(helpers, data, ["up", "k"])) {
      selectNext(-1);
      return;
    }
    // Left/right scroll the ACTIVE list and nothing else (a screenful of
    // the one list, never a page); Tab never touches a single-dataset reader.
    if (keyMatches(helpers, data, ["right", "]"])) {
      scrollList(1);
      return;
    }
    if (keyMatches(helpers, data, ["left", "["])) {
      scrollList(-1);
      return;
    }
    if (keyMatches(helpers, data, ["end"])) {
      state.scroll = Number.MAX_SAFE_INTEGER;
      clampScroll();
      repaint();
      return;
    }
    if (keyMatches(helpers, data, ["home"])) {
      state.scroll = 0;
      repaint();
      return;
    }
  }

  function invalidate() {}

  // The list can be handed to an OPEN view a second time — the command
  // paints the cheap local scan at once and applies the git-ranked order when
  // the checkout's history walk answers, so the viewer never waits on git to
  // appear and a slow walk never freezes it. This behaves like the `s` order
  // toggle, never like a reload: the focused document is re-found by IDENTITY
  // (the reader keeps reading the same file instead of whatever lands at the old
  // index), the window re-anchors on its new position, and the rendered
  // documents are KEPT — only the order moved, so re-reading them would cost the
  // reader the pane they are already reading (and could only surface a
  // difference the settled order never claimed). An answer that is not a list
  // leaves the open view exactly as it is.
  //
  // This seam carries the FLAT listing. A grouped panel is reloaded
  // through `applyGroups` below, which is the same discipline over the model that
  // replaced it.
  function applyDocs(next) {
    if (!Array.isArray(next)) return;
    const focused = current();
    let focusedKey = focused ? documentKey(focused) : null;
    docs = next.slice();
    loadingState = false;
    pruneGoneEntries(new Set(docs.map((d) => documentKey(d))));
    if (pendingInitial !== null) {
      const located = locateDocument(pendingInitial);
      if (located) {
        focusedKey = documentKey(located);
        pendingInitial = null;
      }
    }
    reanchor(focusedKey);
    repaint();
  }

  // The caller owns the grouped model — git is never run here — so
  // an `a` toggle is answered by handing the NEW grouping back. The reader's
  // document is re-applied when the reloaded listing still has it, the fold
  // state is kept per checkout for the groups that survive, and an answer that is
  // not a list leaves the open panel exactly as it is — the same discipline
  // `applyDocs` keeps for the flat listing.
  //
  // `applied.all` names the scope this listing was read in, so the footer's
  // hint moves WITH the data it describes. A reload that keeps the mode (the `r`
  // key, the startup ranking) omits it and the applied mode stands.
  function applyGroups(next, applied: { all?: boolean } = {}) {
    if (!Array.isArray(next)) return;
    const focused = current();
    let focusedKey = focused ? documentKey(focused) : null;
    groups = normalizeGroups(next);
    loadingState = false;
    pruneGoneEntries(new Set((groups || []).flatMap((g) => g.docs.map((d) => documentKey(d)))));
    if (pendingInitial !== null) {
      const located = locateDocument(pendingInitial);
      if (located) {
        focusedKey = documentKey(located);
        pendingInitial = null;
      }
    }
    reanchor(focusedKey);
    repaint();
  }

  // The initial discovery and every reload paint this while they wait, so the
  // panel opens at once and fills when the read lands.
  function setLoading(value) {
    loadingState = value === true;
    repaint();
  }

  // Select one document once it is present in the listing; the workspace panel
  // opens `/odd` focused on a specific ODD path. A path not listed yet is
  // remembered as the pending target for the next asynchronous apply.
  function focusDocument(request) {
    if (typeof request !== "string" || request.length === 0) return false;
    const located = locateDocument(request);
    if (!located) {
      pendingInitial = request;
      return false;
    }
    pendingInitial = null;
    const key = documentKey(located);
    const at = rowOfDoc(key);
    if (at < 0) {
      pendingInitial = request;
      return false;
    }
    state.index = at;
    state.scroll = 0;
    ensureEntry(current());
    reanchor(key);
    repaint();
    return true;
  }

  // The requested document becomes the selection BEFORE the mount load,
  // so the very first frame carries its body and its highlighted row — no key press
  // is needed to see the ODD the caller opened.
  state.index = mountIndex(options.initialDoc);

  // The selected document starts loading as soon as the view exists, so the
  // first frame the host paints already carries content instead of a
  // placeholder.
  ensureEntry(current());

  // Every worktree is always in scope now; callers that still ask receive `true`.
  function requestedScope() {
    return true;
  }

  return {
    render,
    handleInput,
    invalidate,
    handleMouse,
    applyDocs,
    applyGroups,
    setLoading,
    focusDocument,
    requestedAll: requestedScope,
    state,
  };
}

export {
  CONTENT_KEYS,
  createOddView,
  EMPTY_HINT,
  EMPTY_LIST,
  MAX_RETAINED_DOCUMENTS,
  RELOAD_SUPERSEDED,
  SEARCH_KEYS,
};
