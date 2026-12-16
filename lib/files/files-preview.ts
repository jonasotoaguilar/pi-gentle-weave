// @ts-nocheck
// The file picker's preview pane: the pure half of `/files`' right
// pane. It reads no file and paints nothing itself — `lib/files/files-index.ts` already
// bounded the read, and the view paints these cells with the theme — so one
// `readFilePreview` result becomes an exact row/cell list here and can be
// asserted without a repository, a theme or a live highlighter.
//
// What the pane owns:
//   - its own rounded box inside the given width, with the `line/total` position
//     embedded at the right of the TOP border;
//   - a one-cell MARK column between the box's left border and the line-number
//     gutter, always present so marking a line never moves the code: it
//     paints `▏` on every line a stored fragment or the range being chosen covers,
//     in `FRAGMENT_MARK_ROLE` — the role the list paints the mark of a file holding
//     fragments with — and a space otherwise;
//   - a dim gutter numbering each file line once, its wrapped continuation rows
//     aligned under the same text column;
//   - a left-side wrap instead of an ellipsis: a line wider than the pane
//     continues on the next row, so the numbers show it is the same line;
//   - the optional injected highlighter: it runs ONCE per call on the text the
//     reader returned, and a highlighted row goes through the injected ANSI-aware
//     wrapper so a colour run survives the wrap;
//   - the honest notices: a binary/error message; nothing else.
//
// The pane never truncates: every line the reader returned is painted, and a
// long file is reached by scrolling, exactly as an IDE does. The only bound is
// the reader's per-line width clip, whose `…` cost characters inside one line and
// never the line itself.
//
// Plain text is measured and clipped as PLAIN text; a role is attached afterwards.
// The measurement helpers are injected (`metrics`), never
// statically imported: `visibleWidth`, `truncateToWidth` and `wrapTextWithAnsi`.
//
// Cell roles are the five the view paints: `dim` is the gutter, `border` is the
// pane's own box frame, `text` is every other neutral content cell (a source line,
// the binary or error message, the position label, the mark column's blank),
// `muted` is a fragment's comment and `FRAGMENT_MARK_ROLE`/`ADDED_LINE_ROLE` are the
// two marks named above. `FRAGMENT_MARK_ROLE` is also the comment box's whole frame,
// and it is a FOREGROUND role: a row a stored fragment covers wears that `▏` and no
// background at all. A comment's body is the one cell that carries `italic`, and
// the cell is otherwise PLAIN text like every other, so the view can paint the style
// without measuring it. A highlighted cell keeps the `text` role and already
// carries the highlighter's own escapes, so the view never re-tones it.
//
// A line the comparison ADDED wears ONE foreground role,
// `ADDED_LINE_ROLE` — the role the `edit` card paints an addition with — across the
// WHOLE row: the `+` cell that sits immediately left of its number, the number, the
// gutter gap and the line's own CODE text, on every wrapped row that line paints, so
// the line reads `▏ +42 const x = 1`. That `+` cell is reserved on EVERY numbered row,
// blank when the line is not added, so no code column ever moves, and it is counted by
// the widths the pane measures and by the comment indent. Like a changed row of the
// `edit` card, an added line carries no syntax colour of its own: the highlighter's
// paint is dropped for it and its PLAIN source text is what the role paints, while
// every other line keeps its highlight. The mark column keeps `FRAGMENT_MARK_ROLE` and
// the blank gutter of a wrapped continuation row stays `dim`. The diff itself paints
// no background, so its role can never be confused with a selected fragment, and
// it costs no column, so every row keeps the width the host gave the pane.
//
// The pane paints ONE background: `FOCUS_BG`, on every cell of the focused line and of
// the range being chosen — the same `selectedBg` band every focused row of this repo
// wears. A stored fragment paints no background at all: its rows are read
// through the `▏` mark alone. A comment row is never banded, and nothing else in
// the pane carries a background.
//
// A stored fragment that has a comment paints a BLOCK of its own
// AFTER its last line, indented to the code column — the theme's comment role for
// the body, the fragment role on the whole border of a rounded box around it,
// and the whole body italic, so a comment never reads as one more line of code. The
// body wraps inside
// that box, takes at most `COMMENT_MAX_ROWS` rows and elides the rest with `…`; a
// pane with no room for the corners and one body column brackets the same rows with
// a `|` at each end instead, so the block is never a second visual language and
// never a broken frame. The comment being typed paints the same block with a
// trailing `^` caret. A WHOLE-FILE note carries no range, so it marks no line:
// its comment — and the draft of one — paints that same block ABOVE the first line.
// `maxScroll` counts all of those rows, so the last page of a commented preview is
// still full.
//
// The confirmation that asks before a stored fragment goes — or before a
// fragments-only list row drops every fragment a file holds — is one more of those
// blocks, but a FIXED one: the same chrome, stating which fragment goes, in `error`
// and with NO caret because nothing about a confirmation is typed, painted as the
// pane's FIRST body row — right under the top border of a boxed pane, the first
// content row of an unboxed one — whatever the scroll, the focus, or the anchors of
// every other block. It follows no line, so it can never scroll away; the rows it
// spends come OUT of the code area and `maxScroll` counts them, so the last line of
// the file is still reachable. The module only paints what it is handed: the view
// owns the question and its keys.
// biome-ignore-all lint/suspicious/noControlCharactersInRegex: sanitizes terminal escape and control characters

const BOX_TOP_LEFT = "╭";
const BOX_TOP_RIGHT = "╮";
const BOX_BOTTOM_LEFT = "╰";
const BOX_BOTTOM_RIGHT = "╯";
const BOX_HORIZONTAL = "─";
const BOX_VERTICAL = "│";
// The box's two vertical border columns and its top and bottom border rows.
const BOX_COLUMNS = 2;
const BOX_ROWS = 2;
// The box paints only when the body can hold its two border rows plus one
// usable content row, and when one cell is left between its border columns.
const BOX_MIN_BODY_ROWS = BOX_ROWS + 1;
const BOX_MIN_WIDTH = BOX_COLUMNS + 1;
// One space between the line-number gutter and its text.
const GUTTER_GAP = " ";
// The one-cell mark column between the box's left border and the line-number
// gutter, and the glyph a marked line paints there — the same cell the file list
// marks a row with.
const MARK_COLUMN = "\u258f"; // ▏
const MARK_COLUMN_WIDTH = 1;
// The one cell between the mark column and the line number. It is painted `+`
// on a line the comparison added and blank on every other line, so an addition is
// read from the whole row's role and the code column never moves.
const ADDED_MARK = "+";
const ADDED_MARK_WIDTH = 1;
// The role that glyph wears, here and in the list, so a fragment's
// mark and the mark of a file holding fragments are one tint and a fully marked
// file's mark can stay a different one. It is a FOREGROUND role: the
// comment box's whole border is painted with it, and a covered row wears it and no band.
const FRAGMENT_MARK_ROLE = "customMessageLabel";
// The one role a line the comparison added wears — on the `+` immediately
// left of its number, on the number and on the line's own code, across every row it
// wraps into: the role the `edit` card paints an addition with (lib/shared/diff-design.ts).
const ADDED_LINE_ROLE = "toolDiffAdded";
// The band the focused line and the range being chosen wear, the same one every
// focused row of this repo wears (lib/shared/tui-paint.ts `highlight`).
const FOCUS_BG = "selectedBg";
// A comment block's whole frame wears `FRAGMENT_MARK_ROLE` — the role the `▏`
// mark uses — so the box belongs to the fragment it comments on and never reads as
// the pane's own light border.
// One blank cell of breathing room inside the box on each side, so the body never
// touches its frame; the box therefore spends four columns before its first body
// column, which is why the `|` frame below has a state of its own.
const COMMENT_BOX_PADDING = " ";
const COMMENT_BOX_COLUMNS = BOX_COLUMNS + 2 * COMMENT_BOX_PADDING.length;
// The box needs its two corners and one body column; the `|` frame needs its two
// ends and one body column (`BOX_MIN_WIDTH`). Below that a pane has no room for a
// block at all, and none is painted.
const COMMENT_BOX_MIN_WIDTH = COMMENT_BOX_COLUMNS + 1;
// The most body rows a block may paint, and the ellipsis that says more was left.
const COMMENT_MAX_ROWS = 10;
const COMMENT_PIPE = "|";
const ELLIPSIS = "\u2026";
const ELLIPSIS_WIDTH = ELLIPSIS.length;
// Stripped from file text before it reaches a cell: a file's own escape
// sequences are data, never paint, and a control character could break the box.
const OSC_ESCAPE_PATTERN = /(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g;
const NON_OSC_ANSI_ESCAPE_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]/g;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000b-\u000d\u000e-\u001f\u007f-\u009f]/g;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// The draft comment's caret, and the one cell it keeps inside the pane's width.
const COMMENT_CARET = "^";
const CARET_WIDTH = COMMENT_CARET.length;

/** A whole, non-negative number; anything else is nothing. */
function whole(value) {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** File text as terminal-safe plain text: no escape sequence, no control character. */
function sanitize(value) {
  return String(value == null ? "" : value)
    .replace(OSC_ESCAPE_PATTERN, "")
    .replace(NON_OSC_ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_CHARACTER_PATTERN, "");
}

/** One preview line: a tab is two plain cells, so the box stays aligned. */
function displayPreviewText(value) {
  return sanitize(value).replace(/\t/g, "  ");
}

/**
 * The rows one plain line wraps into at `width` cells, cut on grapheme
 * boundaries only, so a wide grapheme is never split across two rows. A
 * non-positive width never wraps; a grapheme wider than a whole row still gets
 * its own row (the content cell decides whether it fits the pane).
 */
function wrapByCells(text, width, metrics) {
  if (width <= 0) return [text];
  const rows = [];
  let row = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const cells = metrics.visibleWidth(segment);
    if (used > 0 && used + cells > width) {
      rows.push(row);
      row = "";
      used = 0;
    }
    row += segment;
    used += cells;
  }
  rows.push(row);
  return rows;
}

/**
 * An ANSI-aware wrap that answers nothing usable falls back to the whole text. Used
 * for a highlighted line, whose colour runs must survive the cut, and for a
 * comment, so neither wraps by a rule of its own.
 */
function wrapAnsi(text, width, metrics) {
  if (width <= 0) return [text];
  try {
    const rows = metrics.wrapTextWithAnsi(text, width);
    if (Array.isArray(rows) && rows.length > 0 && rows.every((row) => typeof row === "string"))
      return rows;
  } catch {
    // Fall through to the unpainted line.
  }
  return [text];
}

/**
 * The highlighter's lines, or `undefined` for the plain preview. Every failure —
 * no highlighter, no path resolver, an unknown language, a throw from either, a
 * list that does not line up with the file — degrades whole, never per line, so
 * the pane is never blank, never an error and never a partial paint. The
 * highlighter runs ONCE per call, on the text the byte budget already bounded.
 */
function highlightedLines(lines, highlight, languageForPath, path) {
  if (lines.length === 0) return undefined;
  if (typeof highlight !== "function" || typeof languageForPath !== "function") return undefined;
  if (typeof path !== "string" || path.length === 0) return undefined;
  try {
    const language = languageForPath(path);
    if (typeof language !== "string" || language.length === 0) return undefined;
    const painted = highlight(lines.join("\n"), language);
    if (!Array.isArray(painted) || painted.length !== lines.length) return undefined;
    if (!painted.every((line) => typeof line === "string")) return undefined;
    return painted;
  } catch {
    return undefined;
  }
}

/**
 * The lines the pane paints, in file order: one per source line with its real
 * number and its PLAIN source text beside the painted one, so an added line can drop
 * the highlighter's paint. A binary or error preview is one message line with no
 * number and no position.
 */
function previewLines(preview, highlight, languageForPath, path) {
  const value = preview && typeof preview === "object" ? preview : { kind: "error", message: "" };
  if (value.kind === "binary" || value.kind === "error") {
    return {
      kind: value.kind,
      total: 0,
      lines: [{ text: displayPreviewText(value.message), number: undefined, highlighted: false }],
    };
  }
  if (value.kind !== "text" || !Array.isArray(value.lines)) {
    return {
      kind: "error",
      total: 0,
      lines: [{ text: displayPreviewText(value.message), number: undefined, highlighted: false }],
    };
  }
  const plain = value.lines.map(displayPreviewText);
  const painted = highlightedLines(plain, highlight, languageForPath, path);
  const lines = plain.map((text, index) => {
    const paintedText = painted === undefined ? text : painted[index];
    return { text: paintedText, plain: text, number: index + 1, highlighted: paintedText !== text };
  });
  return { kind: "text", total: plain.length, lines };
}

/** The last line that starts at or before `row`; a continuation belongs to its line. */
function lineAtRow(rowStarts, row) {
  let low = 0;
  let high = Math.max(0, rowStarts.length - 1);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (rowStarts[middle] <= row) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The file line the top painted row belongs to. */
function topLineNumber(built, rowStarts, row) {
  if (built.lines.length === 0) return undefined;
  return built.lines[lineAtRow(rowStarts, row)].number;
}

/** `top/total`; undefined without line numbers, and never a `+` — nothing is cut. */
function positionLabel(built, rowStarts, scroll) {
  if (built.kind !== "text") return undefined;
  const top = topLineNumber(built, rowStarts, scroll) ?? built.total;
  return `${Math.min(built.total, top)}/${built.total}`;
}

/**
 * Whether file line `number` is one the comparison added. `ranges` is the
 * new-side hunk list (`{start, count}`) and a `null` count is the rest of the file —
 * what a file that is new against the comparison gets. No list, no painted number.
 */
function addedLine(ranges, number) {
  if (!Array.isArray(ranges) || !Number.isFinite(number)) return false;
  for (const range of ranges) {
    if (range === null || typeof range !== "object") continue;
    const start = whole(range.start);
    const count = range.count === null ? Number.POSITIVE_INFINITY : whole(range.count);
    if (count > 0 && number >= start && number < start + count) return true;
  }
  return false;
}

/** Two 1-based inclusive line numbers, either order normalized; nothing when either is not a line. */
function lineSpan(first, second) {
  if (!Number.isFinite(first) || !Number.isFinite(second)) return undefined;
  const start = Math.trunc(first);
  const end = Math.trunc(second);
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

/** Whether 1-based line `number` falls inside one inclusive span. */
function inSpan(span, number) {
  if (span === undefined || !Number.isFinite(number)) return false;
  return number >= span.start && number <= span.end;
}

/** Whether 1-based line `number` falls inside any of the spans. */
function inSpans(spans, number) {
  for (const span of spans) {
    if (inSpan(span, number)) return true;
  }
  return false;
}

/**
 * The stored fragments of one file: the inclusive spans with the comment each one
 * carries, and the whole-file comments, which carry NO range. A fragment that is not
 * two whole lines, or that is not an object at all, is not a fragment: it marks
 * nothing and comments nothing.
 */
function readFragments(fragments) {
  const spans = [];
  const above = [];
  if (!Array.isArray(fragments)) return { spans, above };
  for (const fragment of fragments) {
    if (fragment === null || typeof fragment !== "object") continue;
    const comment = typeof fragment.comment === "string" ? fragment.comment : "";
    const span = lineSpan(fragment.start, fragment.end);
    if (span === undefined) {
      // A whole-file note has no range to mark, so its comment is anchored above
      // the first line instead of under one.
      if (fragment.start === undefined && fragment.end === undefined) above.push(comment);
      continue;
    }
    spans.push({ start: span.start, end: span.end, comment });
  }
  return { spans, above };
}

/**
 * The focus the view handed in: the 1-based line it rests on, the range being
 * chosen (either order, normalized here) and whether the window must follow it.
 * Anything else is no focus, which paints no band and scrolls nothing.
 */
function readFocus(focus) {
  if (focus === null || typeof focus !== "object")
    return { line: undefined, selection: undefined, keepVisible: false };
  const selection =
    focus.selection === null || typeof focus.selection !== "object"
      ? undefined
      : lineSpan(focus.selection.from, focus.selection.to);
  return {
    line: Number.isFinite(focus.line) ? Math.trunc(focus.line) : undefined,
    selection,
    keepVisible: focus.keepVisible === true,
  };
}

/**
 * A row anchored after a 1-based line: the comment being typed. It carries the line it
 * follows and its plain text, and it is painted after that line as a plain block with
 * a role.
 */
function readAnchoredRow(value) {
  if (value === null || typeof value !== "object") return undefined;
  if (!Number.isFinite(value.after)) return undefined;
  return { after: Math.trunc(value.after), text: displayPreviewText(value.text) };
}

/**
 * The confirmation the reader is asked, as the FIXED block the pane paints in its
 * own chrome. It carries the text and nothing positional: the pane's first body row is
 * where it goes, never a line, so a scroll can never take it away.
 */
function readFixedBlock(value) {
  if (value === null || typeof value !== "object") return undefined;
  return { text: displayPreviewText(value.text) };
}

/**
 * The rows `text` wraps into at `width` cells, each clipped to it so a grapheme
 * wider than the column still never overflows, capped at `COMMENT_MAX_ROWS` rows —
 * the last of them elided with `…` when more was left. `caret` keeps one cell for the
 * draft's `^` and drops it on the last row; without room for a comment, no row at all.
 */
function commentChunks(text, width, metrics, caret) {
  const room = caret ? width - CARET_WIDTH : width;
  if (room <= 0) return [];
  const wrapped = wrapAnsi(text, room, metrics).map((chunk) =>
    metrics.visibleWidth(chunk) <= room ? chunk : metrics.truncateToWidth(chunk, room, ""),
  );
  const kept = wrapped.slice(0, COMMENT_MAX_ROWS);
  if (wrapped.length > COMMENT_MAX_ROWS) {
    const last = COMMENT_MAX_ROWS - 1;
    const tail = Math.max(0, room - ELLIPSIS_WIDTH - (caret ? CARET_WIDTH : 0));
    const shown =
      metrics.visibleWidth(kept[last]) <= tail
        ? kept[last]
        : metrics.truncateToWidth(kept[last], tail, "");
    kept[last] = `${shown}${ELLIPSIS}`;
  }
  if (!caret) return kept;
  kept[kept.length - 1] = `${kept[kept.length - 1]}${COMMENT_CARET}`;
  return kept;
}

/**
 * One comment block at `blockWidth` columns — the body rows it wraps into and
 * whether they can be boxed. A box needs `COMMENT_BOX_MIN_WIDTH` columns for its two
 * corners, its two blank cells and one body column; a narrower pane brackets the
 * same rows with `|` when two ends and one body column still fit, and paints no block
 * at all below that.
 */
function commentBlock(text, blockWidth, metrics, caret) {
  const boxed = blockWidth >= COMMENT_BOX_MIN_WIDTH;
  if (!boxed && blockWidth < BOX_MIN_WIDTH) return { boxed, rows: [] };
  const bodyWidth = blockWidth - (boxed ? COMMENT_BOX_COLUMNS : BOX_COLUMNS);
  return { boxed, rows: commentChunks(text, bodyWidth, metrics, caret) };
}

/**
 * One content row's cells at `interiorWidth`: the always-present mark column, the
 * gutter — the reserved `+` cell and the number, dim or the added line's role — one
 * gap, the text and the padding that keeps the box square. A grapheme wider than the
 * text column borrows the gap, and one wider than the whole interior paints its own
 * cells alone rather than breaking the frame. A cell of a focused line wears
 * `bg: 'selectedBg'` — the band, never a repaint — so the glyphs keep the role they
 * already had. `textRole` is the role the gap, the text and its padding wear as ONE
 * run: the neutral `text` role, or the addition role on a line the comparison added,
 * which is why the gap is painted with the code rather than in a cell of its own.
 */
function contentCells(
  mark,
  markRole,
  gutter,
  gutterRole,
  text,
  interiorWidth,
  metrics,
  bg,
  textRole,
) {
  if (interiorWidth <= 0) return [];
  const band = bg === undefined ? {} : { bg };
  const cells = [];
  let room = interiorWidth;
  // The mark column comes first and is always painted, so a mark never moves the
  // number or the code.
  const rawMarkWidth = metrics.visibleWidth(mark);
  const markWidth = Math.min(room, rawMarkWidth);
  const shownMark =
    markWidth === rawMarkWidth ? mark : metrics.truncateToWidth(mark, markWidth, "");
  if (shownMark.length > 0) cells.push({ text: shownMark, role: markRole, ...band });
  room -= markWidth;
  const rawGutterWidth = metrics.visibleWidth(gutter);
  const gutterWidth = Math.min(room, rawGutterWidth);
  const shownGutter =
    gutterWidth === rawGutterWidth ? gutter : metrics.truncateToWidth(gutter, gutterWidth, "");
  if (shownGutter.length > 0) cells.push({ text: shownGutter, role: gutterRole, ...band });
  room -= gutterWidth;
  const textWidth = metrics.visibleWidth(text);
  let gap = room >= GUTTER_GAP.length ? GUTTER_GAP : "";
  let shown = text;
  if (textWidth > room - metrics.visibleWidth(gap)) {
    // Dropping the gap is enough for a grapheme one cell wider than the column; a
    // wider one paints no text rather than breaking the frame.
    if (textWidth <= room) gap = "";
    else shown = "";
  }
  const used = markWidth + gutterWidth + metrics.visibleWidth(gap) + metrics.visibleWidth(shown);
  const padding = " ".repeat(Math.max(0, interiorWidth - used));
  const content = `${gap}${shown}${padding}`;
  if (content.length > 0) cells.push({ text: content, role: textRole, ...band });
  return cells;
}

/**
 * One row of a comment block at `interiorWidth` — blank cells out to the
 * code column, then the block: its rounded top or bottom rule, or a body row framed
 * by the box's `│` (or the narrow pane's `|`) on each end with one blank cell of
 * padding inside it. The whole frame wears `FRAGMENT_MARK_ROLE`; the body keeps its
 * own role and `italic`, so the view paints prose where it paints code everywhere
 * else. Every row is measured as PLAIN text here, so a role never moves a column.
 */
function commentCells(indent, slot, interiorWidth, metrics) {
  const cells = [];
  const leadWidth = Math.min(Math.max(0, interiorWidth), indent);
  if (leadWidth > 0) cells.push({ text: " ".repeat(leadWidth), role: "text" });
  const blockWidth = interiorWidth - leadWidth;
  if (blockWidth <= 0) return cells;
  if (slot.kind !== "body") {
    const near = slot.kind === "top" ? BOX_TOP_LEFT : BOX_BOTTOM_LEFT;
    const far = slot.kind === "top" ? BOX_TOP_RIGHT : BOX_BOTTOM_RIGHT;
    const rule = BOX_HORIZONTAL.repeat(Math.max(0, blockWidth - BOX_COLUMNS));
    cells.push({ text: `${near}${rule}${far}`, role: FRAGMENT_MARK_ROLE });
    return cells;
  }
  const inset = slot.piped === true ? BOX_COLUMNS : COMMENT_BOX_COLUMNS;
  const bodyWidth = Math.max(0, blockWidth - inset);
  const padding = " ".repeat(Math.max(0, bodyWidth - metrics.visibleWidth(slot.text)));
  const side = slot.piped === true ? COMMENT_PIPE : BOX_VERTICAL;
  const body =
    slot.piped === true
      ? `${slot.text}${padding}`
      : `${COMMENT_BOX_PADDING}${slot.text}${padding}${COMMENT_BOX_PADDING}`;
  cells.push({ text: side, role: FRAGMENT_MARK_ROLE });
  cells.push({ text: body, role: slot.role, italic: true });
  cells.push({ text: side, role: FRAGMENT_MARK_ROLE });
  return cells;
}

/** The box's top border with the position at its right; without a label it is all dashes. */
function topBorderCells(interiorWidth, label, metrics) {
  const cells = [{ text: BOX_TOP_LEFT, role: "border" }];
  if (label === undefined) {
    if (interiorWidth > 0)
      cells.push({ text: BOX_HORIZONTAL.repeat(interiorWidth), role: "border" });
    cells.push({ text: BOX_TOP_RIGHT, role: "border" });
    return cells;
  }
  const position = interiorWidth > 0 ? metrics.truncateToWidth(label, interiorWidth, "…") : "";
  const positionWidth = Math.min(interiorWidth, metrics.visibleWidth(position));
  const gap = Math.min(1, Math.max(0, interiorWidth - positionWidth));
  const fill = Math.max(0, interiorWidth - positionWidth - gap);
  if (fill > 0) cells.push({ text: BOX_HORIZONTAL.repeat(fill), role: "border" });
  const tail = `${" ".repeat(gap)}${position}`;
  if (tail.length > 0) cells.push({ text: tail, role: "text" });
  cells.push({ text: BOX_TOP_RIGHT, role: "border" });
  return cells;
}

/** The box's bottom border: one border-tone run between its two corners. */
function bottomBorderCells(interiorWidth) {
  const cells = [{ text: BOX_BOTTOM_LEFT, role: "border" }];
  if (interiorWidth > 0) cells.push({ text: BOX_HORIZONTAL.repeat(interiorWidth), role: "border" });
  cells.push({ text: BOX_BOTTOM_RIGHT, role: "border" });
  return cells;
}

/** One boxed content row: the interior framed by the box's two border cells, both wearing the row's band. */
function boxedCells(interior, bg) {
  const band = bg === undefined ? {} : { bg };
  return [
    { text: BOX_VERTICAL, role: "border", ...band },
    ...interior,
    { text: BOX_VERTICAL, role: "border", ...band },
  ];
}

/** The unbordered position row: the label at the pane's right, or a blank row. */
function positionRowCells(width, label, metrics) {
  if (width <= 0) return [];
  if (label === undefined) return [{ text: " ".repeat(width), role: "text" }];
  const shown =
    metrics.visibleWidth(label) <= width ? label : metrics.truncateToWidth(label, width, "…");
  const padding = Math.max(0, width - metrics.visibleWidth(shown));
  return [{ text: `${" ".repeat(padding)}${shown}`, role: "text" }];
}

/**
 * The preview pane's rows.
 *
 * @param {{kind: string, lines?: string[], message?: string}} preview
 *   the object `lib/files/files-index.ts` `readFilePreview` returns.
 * @param {{width: number, height: number, scroll?: number, highlight?: Function,
 *   languageForPath?: Function, path?: string, addedRanges?: Array<{start: number,
 *   count: number|null}>, fragments?: Array<{start: number, end: number, comment?: string}>,
 *   focus?: {line: number, selection?: {from: number, to: number}, keepVisible?: boolean},
 *   draftComment?: {after: number, text?: string},
 *   confirmBlock?: {text?: string}, metrics: object}} options
 *   `width`/`height` are the pane's cells and rows including the box (when it
 *   paints); `scroll` is the first painted wrapped row; `addedRanges` is the
 *   new-side line list the comparison added, and every row such a line paints wears
 *   `ADDED_LINE_ROLE`, while a line outside it keeps the dim number it always had;
 *   `fragments` are the ranges already stored for this file
 *   with their comments, and an entry with NO range is a whole-file note whose
 *   comment is anchored above the first line; `focus` is the 1-based focused
 *   line, the range being chosen (either order) and whether the window must follow
 *   the focus; and `draftComment` is the comment being typed after a line — after
 *   line 0, or less, it is the draft of a whole-file note, anchored above the first
 *   line with it. `confirmBlock` is the confirmation the reader is asked, painted in
 *   the same chrome as the pane's FIRST body row — never after a line, so no scroll can
 *   take it away — in the `error` role and with no caret, because nothing about it is
 *   typed; the rows it spends come out of the code area. The module owns the line
 *   total, so it is never passed in.
 * @returns {{rows: Array<{cells: Array<{text: string, role: string, bg?: string, italic?: boolean}>}>, maxScroll: number, boxed: boolean}}
 */
function previewRows(preview, options) {
  const settings = options || {};
  const metrics = settings.metrics;
  const width = whole(settings.width);
  const height = whole(settings.height);
  const boxed = height >= BOX_MIN_BODY_ROWS && width >= BOX_MIN_WIDTH;
  const interiorWidth = boxed ? width - BOX_COLUMNS : width;
  const contentRows = boxed ? Math.max(0, height - BOX_ROWS) : Math.max(0, height - 1);
  const built = previewLines(preview, settings.highlight, settings.languageForPath, settings.path);
  const gutterWidth = Math.max(1, String(built.total).length);
  // The reserved added cell is spent by every numbered row before the number,
  // so it is measured once here and once by the comment indent below.
  const gutterColumns = ADDED_MARK_WIDTH + gutterWidth;
  const textWidth = Math.max(
    0,
    interiorWidth - MARK_COLUMN_WIDTH - gutterColumns - GUTTER_GAP.length,
  );
  // A comment row is indented to the code column, and the block spends its own frame on what
  // that column leaves.
  const commentIndent = MARK_COLUMN_WIDTH + gutterColumns + GUTTER_GAP.length;
  const commentBlockWidth = Math.max(0, interiorWidth - commentIndent);
  const addedRanges = settings.addedRanges;
  const { spans: fragments, above } = readFragments(settings.fragments);
  const focus = readFocus(settings.focus);
  const draft = readAnchoredRow(settings.draftComment);
  // The confirmation is a fixed block of the pane's chrome, not a row of the
  // flattened list, so it is measured once here and painted above the window.
  const confirm = readFixedBlock(settings.confirmBlock);
  const fixed = [];
  // The focused line and every line of the range being chosen wear the one
  // band the focus wears; a line that is neither carries no `bg` at all.
  const focusedOrChosen = (number) =>
    Number.isFinite(number) && (focus.line === number || inSpan(focus.selection, number));

  // Flatten the lines, and the comment rows each one earns, into the painted row
  // list once, so the window, the scroll math, the position and `maxScroll` all
  // count the same rows.
  const rowStarts = [];
  const slots = [];
  const lineSpans = new Map();
  // A whole-file note, and the draft of one, anchor above the first line: they
  // mark no line at all and paint the same block a fragment comment paints.
  const blockWriter = (target) => (text, role, caret) => {
    const block = commentBlock(text, commentBlockWidth, metrics, caret);
    if (block.rows.length === 0) return;
    if (block.boxed) target.push({ comment: true, kind: "top" });
    for (const row of block.rows) {
      target.push({ comment: true, kind: "body", piped: !block.boxed, text: row, role });
    }
    if (block.boxed) target.push({ comment: true, kind: "bottom" });
  };
  const commentSlots = blockWriter(slots);
  // The confirmation's rows live in the pane's own chrome, above every anchored
  // block, so they are written to their own list.
  if (confirm !== undefined) blockWriter(fixed)(confirm.text, "error", false);
  for (const comment of above) {
    const text = displayPreviewText(comment);
    if (text.trim().length === 0) continue;
    commentSlots(text, "muted", false);
  }
  if (draft !== undefined && draft.after <= 0) commentSlots(draft.text, "text", true);
  for (let index = 0; index < built.lines.length; index += 1) {
    const line = built.lines[index];
    rowStarts.push(slots.length);
    const added = addedLine(addedRanges, line.number);
    // An added line carries no syntax colour of its own, exactly as a changed row
    // of the `edit` card, so its PLAIN text is what wraps and the highlighter's paint
    // is dropped for it. Every other line keeps the highlight it had.
    const rows =
      line.highlighted && !added
        ? wrapAnsi(line.text, textWidth, metrics)
        : wrapByCells(added ? line.plain : line.text, textWidth, metrics);
    const start = slots.length;
    // A stored fragment and the range being chosen both mark their lines, in
    // the one fragment role. That mark is all a covered row wears, so the slot
    // carries nothing else about the fragment.
    const marked = inSpans(fragments, line.number) || inSpan(focus.selection, line.number);
    rows.forEach((text, offset) => {
      slots.push({ number: line.number, first: offset === 0, text, marked, added });
    });
    if (line.number !== undefined) lineSpans.set(line.number, { start, end: slots.length - 1 });
    // The comments a fragment stored for this line ends with, then the one
    // being typed after it, each as the rows it wraps into.
    for (const fragment of fragments) {
      if (fragment.end !== line.number) continue;
      const comment = displayPreviewText(fragment.comment);
      if (comment.trim().length === 0) continue;
      commentSlots(comment, "muted", false);
    }
    if (draft !== undefined && draft.after === line.number) commentSlots(draft.text, "text", true);
  }
  // The confirmation's rows come OUT of the code area, clipped to what the pane can
  // hold — a block taller than the pane paints its first rows, as any block in a pane
  // too short for it does — so the pane paints every row it painted before and
  // `maxScroll` counts the rows the confirmation spends.
  const fixedRows = Math.min(fixed.length, contentRows);
  const codeRows = contentRows - fixedRows;
  const totalRows = slots.length;
  const maxScroll = Math.max(0, totalRows - codeRows);
  const requested = Number.isFinite(settings.scroll) ? Math.trunc(settings.scroll) : 0;
  let scroll = Math.max(0, Math.min(maxScroll, requested));
  // `keepVisible` scrolls the focused line into the painted window, clamped at
  // both ends, so a focus moved one line past the last painted row scrolls by one.
  const focusedSpan = lineSpans.get(focus.line);
  // Only the code rows carry lines, so the window that must follow the focus is the
  // code area the confirmation leaves.
  if (focus.keepVisible && focusedSpan !== undefined && codeRows > 0) {
    if (focusedSpan.start < scroll) scroll = focusedSpan.start;
    else if (focusedSpan.end >= scroll + codeRows) scroll = focusedSpan.end - codeRows + 1;
    scroll = Math.max(0, Math.min(maxScroll, scroll));
  }
  const rows = [];

  if (width <= 0 || height <= 0) return { rows, maxScroll, boxed };

  const label = positionLabel(built, rowStarts, scroll);
  const bandOf = (row) => {
    const slot = slots[row];
    if (slot === undefined) return undefined;
    // The focus band is the pane's only background, so a row outside the focused
    // line and the range being chosen carries none, whatever covers it.
    return focusedOrChosen(slot.number) ? FOCUS_BG : undefined;
  };
  const contentCellAt = (row, bg) => {
    const slot = slots[row];
    if (slot === undefined) {
      return contentCells(
        " ",
        "text",
        " ".repeat(gutterColumns),
        "dim",
        "",
        interiorWidth,
        metrics,
        undefined,
        "text",
      );
    }
    if (slot.comment === true) return commentCells(commentIndent, slot, interiorWidth, metrics);
    const numbered = slot.first && slot.number !== undefined;
    // The reserved cell sits immediately left of the number, painted `+` on a
    // line the comparison added and blank on every other numbered row, so the code
    // column never shifts.
    const numberField = numbered
      ? String(slot.number).padStart(gutterWidth)
      : " ".repeat(gutterWidth);
    const addedMark = numbered && slot.added ? ADDED_MARK : " ".repeat(ADDED_MARK_WIDTH);
    const gutter = `${addedMark}${numberField}`;
    // The whole row of a line the comparison added wears the one addition role —
    // its `+` cell, its number and its code, on every row it wraps into — while a
    // continuation row's blank gutter stays `dim`. A line outside the change keeps
    // the dim gutter and the neutral text cell it always had.
    const gutterRole = numbered && slot.added ? ADDED_LINE_ROLE : "dim";
    const textRole = slot.added ? ADDED_LINE_ROLE : "text";
    const markedHere = slot.marked && slot.first;
    return contentCells(
      markedHere ? MARK_COLUMN : " ",
      markedHere ? FRAGMENT_MARK_ROLE : "text",
      gutter,
      gutterRole,
      slot.text,
      interiorWidth,
      metrics,
      bg,
      textRole,
    );
  };

  // The content area's row at `offset` is the confirmation's fixed rows first, then
  // the flattened rows from the scroll — so the code always starts below the block.
  const areaAt = (offset) => {
    if (offset < fixedRows) {
      return {
        cells: commentCells(commentIndent, fixed[offset], interiorWidth, metrics),
        band: undefined,
      };
    }
    const row = scroll + offset - fixedRows;
    const band = bandOf(row);
    return { cells: contentCellAt(row, band), band };
  };

  if (boxed) {
    rows.push({ cells: topBorderCells(interiorWidth, label, metrics) });
    for (let offset = 0; offset < contentRows; offset += 1) {
      const area = areaAt(offset);
      rows.push({ cells: boxedCells(area.cells, area.band) });
    }
    rows.push({ cells: bottomBorderCells(interiorWidth) });
  } else {
    rows.push({ cells: positionRowCells(width, label, metrics) });
    for (let offset = 0; offset < contentRows; offset += 1) {
      rows.push({ cells: areaAt(offset).cells });
    }
  }
  return { rows, maxScroll, boxed };
}

export { ADDED_LINE_ROLE, FRAGMENT_MARK_ROLE, previewRows };
