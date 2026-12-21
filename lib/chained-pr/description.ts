/**
 * Commit-message description sections for the chained-PR core.
 *
 * Pure and Pi-independent. Every chain commit is expected to carry
 * `What and why` and `How it was tested` sections in its message body
 * (see the commit-description guard); this module parses them out so
 * PR bodies are rendered from the commit descriptions, and reports
 * which sections are missing (or empty) so callers can ask for them.
 */

export interface DescriptionSections {
  whatAndWhy: string | null;
  howItWasTested: string | null;
}

const SECTION_NAMES = [
  { key: "whatAndWhy", name: "What and why" },
  { key: "howItWasTested", name: "How it was tested" },
] as const;

type SectionKey = (typeof SECTION_NAMES)[number]["key"];

const MARKDOWN_HEADING_RE = /^\s{0,3}#{1,6}(?:\s+.*)?$/;
const TRAILER_LINE_RE = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/;

/**
 * Trailer keys recognized as commit trailers (the transient `Risk:` plus
 * the standard git trailers). A final paragraph is only stripped from
 * description sections when it carries at least one of these: after the
 * `Risk:` strip, a trailing prose line like `Command: npm test` becomes
 * the final paragraph and must stay section content, not be mistaken
 * for a trailer block.
 */
const KNOWN_TRAILER_KEYS = new Set([
  "risk",
  "co-authored-by",
  "signed-off-by",
  "reviewed-by",
  "acked-by",
  "reported-by",
  "tested-by",
  "suggested-by",
  "cc",
  "link",
]);

/** Whether a trailer block carries a recognized trailer key. */
function hasKnownTrailer(lines: readonly string[], start: number, end: number): boolean {
  for (let i = start; i <= end; i++) {
    const match = TRAILER_LINE_RE.exec(lines[i] ?? "");
    if (match?.[1] && KNOWN_TRAILER_KEYS.has(match[1].toLowerCase())) return true;
  }
  return false;
}

/**
 * Index where the trailing trailer block starts (`git interpret-trailers`
 * rules): the last paragraph, preceded by a blank line, made only of
 * trailer lines and indented continuations with at least one trailer.
 * Returns -1 when the message has no trailer block.
 */
function trailerBlockStart(lines: readonly string[]): number {
  let end = lines.length - 1;
  while (end >= 0 && (lines[end] ?? "").trim() === "") end -= 1;
  if (end < 0) return -1;
  let start = end;
  while (start > 0 && (lines[start - 1] ?? "").trim() !== "") start -= 1;
  if (start === 0) return -1;
  let hasTrailer = false;
  for (const raw of lines.slice(start, end + 1)) {
    if (/^[ \t]/.test(raw)) continue;
    if (!TRAILER_LINE_RE.test(raw)) return -1;
    hasTrailer = true;
  }
  return hasTrailer ? start : -1;
}

/**
 * If `line` is a recognized section heading, return its key and any
 * inline content after the colon. Recognized lines are: optional
 * `#` heading prefix (1-6), optional `**`, case-insensitive
 * `What and why` / `How it was tested`, optional trailing `:`,
 * optional closing `**`. Anything else is not a heading.
 */
function matchSectionHeading(line: string): { key: SectionKey; inline: string } | null {
  let rest = line.trim();
  const heading = /^#{1,6}\s+/.exec(rest);
  if (heading) rest = rest.slice(heading[0].length).trim();
  if (rest.startsWith("**")) rest = rest.slice(2).trimStart();
  const lower = rest.toLowerCase();
  for (const section of SECTION_NAMES) {
    if (!lower.startsWith(section.name.toLowerCase())) continue;
    let trailing = rest.slice(section.name.length).trim();
    if (trailing.startsWith("**")) trailing = trailing.slice(2).trimStart();
    if (trailing.startsWith(":")) {
      trailing = trailing.slice(1).trim();
      if (trailing.endsWith("**")) trailing = trailing.slice(0, -2).trim();
      return { key: section.key, inline: trailing };
    }
    if (trailing === "" || trailing === "**") return { key: section.key, inline: "" };
    return null;
  }
  return null;
}

function collectSections(body: string): Record<SectionKey, string[]> {
  const collected: Record<SectionKey, string[]> = { whatAndWhy: [], howItWasTested: [] };
  let current: SectionKey | null = null;
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const trailerStart = trailerBlockStart(lines);
  const contentLines =
    trailerStart === -1 || !hasKnownTrailer(lines, trailerStart, lines.length - 1)
      ? lines
      : lines.slice(0, trailerStart);
  for (const line of contentLines) {
    const heading = matchSectionHeading(line);
    if (heading) {
      current = heading.key;
      collected[current] = heading.inline ? [heading.inline] : [];
      continue;
    }
    if (current === null) continue;
    if (MARKDOWN_HEADING_RE.test(line)) {
      current = null;
      continue;
    }
    collected[current].push(line);
  }
  return collected;
}

/**
 * Parse the `What and why` / `How it was tested` sections out of a
 * commit message body. Section content runs until the next recognized
 * heading or any other markdown heading, and is returned trimmed
 * (internal formatting preserved). Missing sections and sections
 * with empty content yield `null`.
 */
export function parseDescriptionSections(body: string): DescriptionSections {
  const collected = collectSections(body);
  const finish = (key: SectionKey): string | null => {
    const text = collected[key].join("\n").trim();
    return text.length > 0 ? text : null;
  };
  return { whatAndWhy: finish("whatAndWhy"), howItWasTested: finish("howItWasTested") };
}

/** Lines that carry their own markdown block shape and are never joined. */
const BLOCK_LINE_RE = /^(?:\s*(?:[-*+]|\d+[.)])\s|\s{2,}|\t|\||>|#{1,6}\s)/;

/** Whether a section's lines contain prose hard-wrapped across consecutive lines. */
function hasHardWrappedParagraphs(lines: readonly string[]): boolean {
  let fence: string | null = null;
  let previousPlain: string | null = null;
  for (const raw of lines) {
    const trimmed = raw.trim();
    const fenceMatch = /^(```|~~~)/.exec(trimmed);
    if (fence !== null) {
      if (trimmed.startsWith(fence)) fence = null;
      previousPlain = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1] ?? null;
      previousPlain = null;
      continue;
    }
    if (trimmed === "" || BLOCK_LINE_RE.test(raw)) {
      previousPlain = null;
      continue;
    }
    if (previousPlain !== null && !/(?: {2,}|\\)$/.test(previousPlain)) return true;
    previousPlain = raw;
  }
  return false;
}

/**
 * Names of the description sections whose prose is hard-wrapped across lines.
 * The commit guard rejects them: PR bodies rendered from the commit would keep
 * the manual line breaks and render narrow instead of at full width.
 */
export function wrappedParagraphSections(body: string): string[] {
  const collected = collectSections(body);
  const wrapped: string[] = [];
  for (const section of SECTION_NAMES) {
    if (hasHardWrappedParagraphs(collected[section.key])) wrapped.push(section.name);
  }
  return wrapped;
}

/**
 * Join soft-wrapped prose lines into their paragraph so rendered PR bodies use
 * the full width. Blank lines, fenced code, lists, tables, quotes, headings and
 * indented lines keep their line structure; an explicit markdown hard break
 * (two trailing spaces or a trailing backslash) is kept as a line break.
 */
export function reflowParagraphs(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  let buffer: string[] = [];
  const flush = (): void => {
    if (buffer.length === 0) return;
    let merged = (buffer[0] as string).trim();
    for (let index = 1; index < buffer.length; index += 1) {
      const previous = buffer[index - 1] as string;
      const current = (buffer[index] as string).trim();
      if (/ {2,}$/.test(previous)) merged += `  \n${current}`;
      else if (previous.endsWith("\\")) merged += `\\\n${current}`;
      else merged += ` ${current}`;
    }
    out.push(merged);
    buffer = [];
  };
  for (const raw of lines) {
    const trimmed = raw.trim();
    const fenceMatch = /^(```|~~~)/.exec(trimmed);
    if (fence !== null) {
      out.push(raw);
      if (trimmed.startsWith(fence)) fence = null;
      continue;
    }
    if (fenceMatch) {
      flush();
      fence = fenceMatch[1] ?? null;
      out.push(raw);
      continue;
    }
    if (trimmed === "" || BLOCK_LINE_RE.test(raw)) {
      flush();
      out.push(raw);
      continue;
    }
    buffer.push(raw);
  }
  flush();
  return out.join("\n");
}

/**
 * Names of the description sections missing (or empty) in `body`,
 * in the order `What and why`, `How it was tested`.
 */
export function missingDescriptionSections(body: string): string[] {
  const parsed = parseDescriptionSections(body);
  const missing: string[] = [];
  if (parsed.whatAndWhy === null) missing.push("What and why");
  if (parsed.howItWasTested === null) missing.push("How it was tested");
  return missing;
}

export interface MessageTrailer {
  key: string;
  value: string;
}

/**
 * Parse the trailing trailer block of a commit message the way
 * `git interpret-trailers --parse` recognizes it: the final paragraph,
 * preceded by a blank line, containing only `Key: value` trailer lines
 * (and indented continuation lines). A paragraph with prose lines or no
 * preceding blank line yields no trailers.
 */
export function parseTrailerBlock(message: string): MessageTrailer[] {
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  let end = lines.length - 1;
  while (end >= 0 && (lines[end] ?? "").trim() === "") end -= 1;
  const start = trailerBlockStart(lines);
  if (start < 0) return [];
  const trailers: MessageTrailer[] = [];
  let current: MessageTrailer | null = null;
  for (const raw of lines.slice(start, end + 1)) {
    if (/^[ \t]/.test(raw)) {
      // Continuation line belongs to the previous trailer.
      if (current !== null) current.value = `${current.value} ${raw.trim()}`.trim();
      continue;
    }
    const match = TRAILER_LINE_RE.exec(raw);
    if (!match?.[1]) return []; // prose line invalidates the whole trailer block
    const value = (match[2] ?? "").trim();
    current = { key: match[1], value };
    trailers.push(current);
  }
  return trailers.filter((trailer) => trailer.value.length > 0);
}

/**
 * Remove the transient `Risk:` trailer (and its indented continuations)
 * from a commit message, keeping the subject, every other section and
 * any other trailers intact. Only a recognized trailer block is touched:
 * prose mentioning `Risk:` elsewhere is preserved. Idempotent: stripping
 * an already-clean message returns it unchanged.
 */
export function stripRiskTrailer(message: string): string {
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const start = trailerBlockStart(lines);
  if (start < 0) return message;
  let end = lines.length - 1;
  while (end >= 0 && (lines[end] ?? "").trim() === "") end -= 1;
  const kept: string[] = [];
  let skippingRisk = false;
  for (let i = 0; i < start; i++) kept.push(lines[i] ?? "");
  for (let i = start; i <= end; i++) {
    const raw = lines[i] ?? "";
    if (/^[ \t]/.test(raw)) {
      if (!skippingRisk) kept.push(raw);
      continue;
    }
    const match = TRAILER_LINE_RE.exec(raw);
    skippingRisk = match?.[1]?.toLowerCase() === "risk";
    if (!skippingRisk) kept.push(raw);
  }
  while (kept.length > 0 && (kept[kept.length - 1] ?? "").trim() === "") kept.pop();
  return kept.join("\n");
}

/** Whether the commit message carries a non-empty `Risk:` trailer. */
export function hasRiskTrailer(message: string): boolean {
  return parseTrailerBlock(message).some(
    (trailer) => trailer.key.toLowerCase() === "risk" && trailer.value.length > 0,
  );
}
