/**
 * Lexical objective detectors (proposal section 5, lexical strategy): pattern checks over a
 * content item's text, driven by the catalog `detector.params` (matcher lists live in the
 * catalog, not here). Each rule only considers items on its own surface; when a pattern is
 * ambiguous the detector prefers not to fire and the boundary is documented at the check.
 */

import type { ContentItem } from "../extract/types.ts";
import { escapeRegExp, findingFromItem, paramStrings, snippet } from "./helpers.ts";
import type { DetectContext, Detector } from "./types.ts";

function itemsOn(ctx: DetectContext, surfaces: readonly string[]): ContentItem[] {
  // Directive items (subtype `directive`) are machine-handled text: only CQ-COM-011
  // reads them, every other lexical detector ignores them here.
  return ctx.items.filter(
    (item) => surfaces.includes(item.surface) && item.subtype !== "directive",
  );
}

function firstMatch(
  text: string,
  patterns: readonly RegExp[],
): { text: string; index: number } | null {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match !== null) return { text: match[0], index: match.index };
  }
  return null;
}

/** All matches of one pattern, in order, without empty matches. */
function allMatches(text: string, pattern: RegExp): { text: string; index: number }[] {
  const out: { text: string; index: number }[] = [];
  for (const match of text.matchAll(pattern)) {
    if (match[0] !== "") out.push({ text: match[0], index: match.index ?? 0 });
  }
  return out;
}

// ---------------------------------------------------------------------------
// CQ-COM-002 — decorative banner / author attribution in a comment
// Boundary: `@author` / `Author:` are attribution markers by themselves. The
// `Added by` / `Created by` forms fire only with a person-like target — a
// capitalised multi-word name, an `@handle`, an email, or a date — so ordinary
// prose about code creating things ("created by the agent", "created by this
// call", a backticked function name) never fires. The target shapes are
// script-agnostic; the attribution verbs are the catalogued English vocabulary.
// ---------------------------------------------------------------------------

const BANNER_RUN = /([=\-*_#~^])\1{4,}/;
const PERSON_LIKE_TARGET = String.raw`(?:[A-Z][A-Za-z'’.-]*(?:\s+[A-Z][A-Za-z'’.-]*)+|@[A-Za-z0-9_][\w.-]*|[^\s<>]+@[^\s<>]+\.[^\s<>]+|\d{4}-\d{2}-\d{2})`;
const AUTHOR_PATTERNS: readonly RegExp[] = [
  /@author\b[^\n]*/i,
  /\bAuthor\s*:[^\n]*/,
  new RegExp(`\\b[Aa]dded\\s+[Bb]y\\s+(?:${PERSON_LIKE_TARGET})`),
  new RegExp(`\\b[Cc]reated\\s+[Bb]y\\s+(?:${PERSON_LIKE_TARGET})`),
  /\bby\s+[A-Z][A-Za-z'’.-]*(?:\s+[A-Z][A-Za-z'’.-]*)+\s*(?:,|—|--|-)\s*\d{4}-\d{2}-\d{2}\b/,
  /\b\d{4}-\d{2}-\d{2}\s+(?:by|—|--)\s*[A-Z][^\n]*/,
];
const LICENSE_MARKER = /\blicen[cs]e\b|SPDX|copyright/i;

export const com002Detector: Detector = {
  ruleId: "CQ-COM-002",
  detect(ctx) {
    const shapes = paramStrings("CQ-COM-002", "shapes");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment"])) {
      // License headers are excluded upstream (catalog `excludes`); a comment that carries a
      // license marker is treated as one and never flagged here.
      if (LICENSE_MARKER.test(item.text)) continue;
      for (const [lineIndex, rawLine] of item.text.split("\n").entries()) {
        const line = rawLine.trim();
        if (line === "") continue;
        const offset = item.text.indexOf(rawLine);
        if (shapes.includes("banner-separator")) {
          const banner = line.match(BANNER_RUN);
          // A banner line is mostly decoration: the repeated run covers most of the line.
          if (banner !== null && banner[0].length >= Math.max(5, Math.floor(line.length * 0.6))) {
            findings.push(
              findingFromItem(
                "CQ-COM-002",
                item,
                snippet(banner[0]),
                "banner separator in a comment",
                offset,
              ),
            );
            continue;
          }
        }
        if (shapes.includes("author-attribution")) {
          const hit = firstMatch(line, AUTHOR_PATTERNS);
          if (hit !== null) {
            findings.push(
              findingFromItem(
                "CQ-COM-002",
                item,
                snippet(hit.text),
                `author attribution "${snippet(hit.text, 40)}"`,
                offset + hit.index,
              ),
            );
          }
        }
        void lineIndex;
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-COM-003 — any TODO/FIXME/XXX/HACK deferred-work marker in a comment
// Boundary: word-boundary and case-sensitive — markers are the uppercase words in
// the catalog, so a lowercase `todo` (an English word, or an ODD status name)
// never fires. A marker adjacent to `/` is part of a slash-separated marker
// vocabulary list naming the markers themselves, not deferred work, and never
// fires. No issue-reference or owner exception — the fix direction is to do the
// work or track it in an issue and remove the marker.
// ---------------------------------------------------------------------------

export const com003Detector: Detector = {
  ruleId: "CQ-COM-003",
  detect(ctx) {
    const markers = paramStrings("CQ-COM-003", "markers");
    if (markers.length === 0) return [];
    const markerPattern = new RegExp(`\\b(?:${markers.map(escapeRegExp).join("|")})\\b`, "g");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment", "docstring"])) {
      for (const hit of allMatches(item.text, markerPattern)) {
        const before = hit.index > 0 ? (item.text[hit.index - 1] ?? "") : "";
        const after = item.text[hit.index + hit.text.length] ?? "";
        if (before === "/" || after === "/") continue;
        findings.push(
          findingFromItem(
            "CQ-COM-003",
            item,
            hit.text,
            `deferred-work marker "${hit.text}" in a comment`,
            hit.index,
          ),
        );
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-COM-005 — session narration / context leak in a comment
// Boundary: identifier-arrow narration also fires — a catalog change verb within
// 60 chars before an `a -> b` / `a \u2192 b` / `a => b` arrow with identifier sides
// narrates the change ("Renamed parseInput -> parseTokens"), while a bare
// data-flow arrow ("input -> parse -> output", no change verb) never fires and
// a verb or arrow inside double-quoted or backticked vocabulary never fires.
// Otherwise, change-verb narration fires only at a sentence start — the start of the
// comment/docstring text, or the first content line after a line ending in sentence
// punctuation (`.`, `!`, `?`, `;`). A verb opening an arbitrary wrapped continuation
// line never fires. An opening verb (or `we`/`I` + verb at a sentence start) counts
// as narration only when its object is a determiner (the, a, an, this, that, our,
// its, their, his, her, some, all, every) or a capitalised identifier/pronoun, so
// modifier and contract uses (a removed-directory return description, a fixed argv,
// an added/deleted count) never fire. Hits inside double-quoted or backticked
// vocabulary never fire — a comment naming the detector's own example phrases
// is vocabulary, not narration. A `Phase N` / `Step N` / `Task N` label at the
// start of a line, optionally parenthesised and followed by `:`/`—`/`-`,
// introduces a scenario (typically a test scenario) and never fires. Session
// phrases from the catalog fire anywhere except inside double quotes or
// backtick spans, while the bare unquoted word still fires. Timeless
// uses ("the cache is updated when …", fixed-point arithmetic —
// the verb pattern requires whitespace after the verb, so a hyphenated compound
// never matches) never fire.
// ---------------------------------------------------------------------------

const OBJECT_DETERMINERS = new Set([
  "the",
  "a",
  "an",
  "this",
  "that",
  "our",
  "its",
  "their",
  "his",
  "her",
  "some",
  "all",
  "every",
]);

function objectQualifies(tokenRaw: string): boolean {
  const token = tokenRaw.replace(/^[`([{<'"“]+/, "").replace(/[`)\]}>'"’”.,;:!?]+$/, "");
  if (OBJECT_DETERMINERS.has(token.toLowerCase())) return true;
  return /^[A-Z][A-Za-z0-9_$]*$/.test(token);
}

/** Offsets of sentence-start positions: text start, and content-line starts after a sentence-ending line. */
function sentenceStartOffsets(text: string): number[] {
  const starts: number[] = [];
  let offset = 0;
  let seenContent = false;
  let previousEndsSentence = true;
  for (const line of text.split("\n")) {
    if (line.trim() !== "") {
      if (!seenContent || previousEndsSentence) {
        const decoration = /^\s*(?:[*#]+\s*)?/.exec(line);
        starts.push(offset + (decoration !== null ? decoration[0].length : 0));
      }
      seenContent = true;
      previousEndsSentence = /[.!?;]\s*$/.test(line);
    }
    offset += line.length + 1;
  }
  return starts;
}

/** Ranges of double-quoted or backtick spans on each line; hits inside them are vocabulary, not narration. */
function quotedRanges(text: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  for (const match of text.matchAll(/"[^"\n]*"|`[^`\n]*`/g)) {
    ranges.push({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  return ranges;
}

/** True for a scenario label: line-start Step/Phase/Task N, optional paren, then `:`/`—`/`-`. */
function isScenarioLabel(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
  if (!/^\s*(?:[*#]+\s*)?$/.test(text.slice(lineStart, index))) return false;
  return /^(?:step|phase|task)\s+#?\d+\s*(?:\([^)]*\)\s*)?[:\u2014-]/i.test(text.slice(index));
}

export const com005Detector: Detector = {
  ruleId: "CQ-COM-005",
  detect(ctx) {
    const phrases = paramStrings("CQ-COM-005", "phrases");
    const verbs = paramStrings("CQ-COM-005", "changeVerbs");
    const arrowPatterns = paramStrings("CQ-COM-005", "arrowPatterns").map(
      (source) => new RegExp(source, "g"),
    );
    const findings: ReturnType<typeof findingFromItem>[] = [];
    const phrasePattern =
      phrases.length > 0
        ? new RegExp(`\\b(?:${phrases.map(escapeRegExp).join("|")})\\b`, "i")
        : null;
    const verbList = verbs.map(escapeRegExp).join("|");
    const openingVerb = new RegExp(`^(${verbList})\\b\\s+(\\S+)`, "i");
    const firstPersonVerb = new RegExp(`^(?:we|I)\\s+(?:now\\s+)?(${verbList})\\b\\s+(\\S+)`, "i");
    const referencePatterns: readonly RegExp[] = [
      /\bstep\s+\d+\b[^\n]{0,40}/gi,
      /\bphase\s+\d+\b[^\n]{0,40}/gi,
      /\btask\s+#?\d+\b[^\n]{0,40}/gi,
    ];
    for (const item of itemsOn(ctx, ["comment", "docstring"])) {
      const hits: { text: string; index: number; kind: string }[] = [];
      if (phrasePattern !== null) {
        for (const hit of allMatches(item.text, new RegExp(phrasePattern.source, "gi"))) {
          hits.push({ ...hit, kind: "session phrase" });
        }
      }
      for (const start of sentenceStartOffsets(item.text)) {
        const rest = item.text.slice(start);
        const line = rest.split("\n")[0] ?? "";
        const verbHit = openingVerb.exec(rest) ?? firstPersonVerb.exec(rest);
        if (verbHit !== null && objectQualifies(verbHit[2] ?? "")) {
          hits.push({ text: line.slice(0, 120), index: start, kind: "change narration" });
        }
      }
      // Identifier-arrow narration: a change verb in the 60 chars before the arrow.
      const verbPattern =
        verbs.length > 0
          ? new RegExp(`\\b(?:${verbs.map(escapeRegExp).join("|")})\\b`, "gi")
          : null;
      if (verbPattern !== null) {
        const quotedArrows = quotedRanges(item.text);
        for (const pattern of arrowPatterns) {
          for (const arrow of allMatches(item.text, pattern)) {
            if (quotedArrows.some((r) => arrow.index >= r.start && arrow.index < r.end)) continue;
            const windowStart = Math.max(0, arrow.index - 60);
            const windowText = item.text.slice(windowStart, arrow.index);
            verbPattern.lastIndex = 0;
            let verb = verbPattern.exec(windowText);
            let lastVerb: { text: string; index: number } | null = null;
            while (verb !== null) {
              lastVerb = { text: verb[0], index: windowStart + (verb.index ?? 0) };
              if (verb[0] === "") verbPattern.lastIndex++;
              verb = verbPattern.exec(windowText);
            }
            if (lastVerb === null) continue;
            if (quotedArrows.some((r) => lastVerb.index >= r.start && lastVerb.index < r.end)) {
              continue;
            }
            hits.push({
              text: item.text.slice(lastVerb.index, arrow.index + arrow.text.length),
              index: lastVerb.index,
              kind: "change narration with identifier arrow",
            });
          }
        }
      }
      for (const pattern of referencePatterns) {
        for (const hit of allMatches(item.text, pattern)) {
          if (/^(?:step|phase|task)\b/i.test(hit.text) && isScenarioLabel(item.text, hit.index)) {
            continue;
          }
          hits.push({ ...hit, kind: "change narration" });
        }
      }
      hits.sort((a, b) => a.index - b.index);
      const quoted = quotedRanges(item.text);
      const seen = new Set<string>();
      for (const hit of hits) {
        const key = `${hit.index}:${hit.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (quoted.some((range) => hit.index >= range.start && hit.index < range.end)) continue;
        findings.push(
          findingFromItem(
            "CQ-COM-005",
            item,
            snippet(hit.text),
            `${hit.kind} "${snippet(hit.text, 50)}" narrates the session instead of describing the code`,
            hit.index,
          ),
        );
        break; // One finding per item: the first narration phrase is the evidence.
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-COM-009 — planning reference (ODD id or PRD section) cited inline
// Boundary: the catalog patterns are case-sensitive, so lowercase never fires.
// A bare id outside parentheses and without the `ODD` prefix never fires
// (`S1`, `T1`, `I6` alone can be variables or units); a spaced `(S 5)` is not
// an id, and `PRD` without a section number never fires. A parenthesised
// group is the whole match, and overlapping hits (a bare PRD pattern inside
// its own parentheses) collapse to the earliest, longest hit. The patterns
// are language-agnostic: they run over the text of any classified
// comment/docstring item regardless of comment syntax. One finding per
// distinct hit, in text order.
// ---------------------------------------------------------------------------

export const com009Detector: Detector = {
  ruleId: "CQ-COM-009",
  detect(ctx) {
    const patterns = paramStrings("CQ-COM-009", "patterns").map(
      (source) => new RegExp(source, "g"),
    );
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment", "docstring"])) {
      const hits: { text: string; index: number }[] = [];
      for (const pattern of patterns) {
        hits.push(...allMatches(item.text, pattern));
      }
      hits.sort((a, b) => a.index - b.index || b.text.length - a.text.length);
      const accepted: { start: number; end: number }[] = [];
      for (const hit of hits) {
        const end = hit.index + hit.text.length;
        if (accepted.some((span) => hit.index < span.end && end > span.start)) continue;
        accepted.push({ start: hit.index, end });
        findings.push(
          findingFromItem(
            "CQ-COM-009",
            item,
            hit.text,
            `planning reference "${snippet(hit.text, 40)}" cites a document outside the code`,
            hit.index,
          ),
        );
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-COM-010 — future-intent placeholder in a comment
// Boundary: the catalog patterns (compiled case-insensitive) name deferred
// implementation work — "will be added later", "future enhancement", "not yet
// supported", "implement ... later" — so runtime prose about later execution
// ("the retry runs later", "timeouts are handled later by the scheduler")
// never fires. Hits inside double-quoted or backticked vocabulary never fire.
// One finding per item: the earliest placeholder is the evidence.
// ---------------------------------------------------------------------------

export const com010Detector: Detector = {
  ruleId: "CQ-COM-010",
  detect(ctx) {
    const patterns = paramStrings("CQ-COM-010", "patterns").map(
      (source) => new RegExp(source, "gi"),
    );
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment", "docstring"])) {
      const hits: { text: string; index: number }[] = [];
      for (const pattern of patterns) hits.push(...allMatches(item.text, pattern));
      if (hits.length === 0) continue;
      hits.sort((a, b) => a.index - b.index || b.text.length - a.text.length);
      const quoted = quotedRanges(item.text);
      const hit = hits.find(
        (candidate) => !quoted.some((r) => candidate.index >= r.start && candidate.index < r.end),
      );
      if (hit === undefined) continue;
      findings.push(
        findingFromItem(
          "CQ-COM-010",
          item,
          hit.text,
          `future-intent placeholder "${snippet(hit.text, 50)}" describes intent instead of current behavior`,
          hit.index,
        ),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-COM-011 — check suppression without a stated reason
// Boundary: only subtype `directive` items are inspected, and only the catalog
// suppression prefixes (longest match wins, case-insensitive) — machine
// directives that are not suppressions (shebang, `go:build`, `fmt:`, `cspell:`)
// never fire. After the prefix, bracketed codes (`[misc]`), `key=code` tokens
// and rule-code tokens (slash/hyphen paths, ALL-CAPS codes, `code123` shapes)
// plus punctuation are stripped; any remaining prose word (`-- reason`, a
// biome explanation, an `@ts-expect-error` description) is a stated reason and
// never fires. One finding per directive item.
// ---------------------------------------------------------------------------

const RULE_CODE_TOKEN = /^(?:[@\w]+(?:[/-][\w-]+)+|[A-Z]+\d+|[A-Z][A-Z0-9_]+|[a-z_]+\d+)$/;

function directiveHasReason(remainder: string): boolean {
  const withoutBrackets = remainder.replace(/\[[^\]]*\]/g, " ");
  // Directive-name variants stuck to the prefix (`eslint-disable-next-line`).
  const rest = withoutBrackets.replace(/^\s*-(?:next-line|line)\b/, " ");
  for (const rawToken of rest.split(/\s+/)) {
    if (rawToken === "") continue;
    let token = rawToken.replace(/^[^A-Za-z0-9@]+/, "").replace(/[^A-Za-z0-9]+$/, "");
    if (token === "") continue;
    // `key=code` shapes (`disable=SC2086`, `disable=missing-docstring`): the
    // value side is a rule code, not prose.
    const eq = token.indexOf("=");
    if (eq > 0) token = token.slice(eq + 1);
    const parts = token.split(",").filter((part) => part !== "");
    const prose = parts.some((part) => !RULE_CODE_TOKEN.test(part));
    if (prose) return true;
  }
  return false;
}

export const com011Detector: Detector = {
  ruleId: "CQ-COM-011",
  detect(ctx) {
    const directives = paramStrings("CQ-COM-011", "directives")
      .slice()
      .sort((a, b) => b.length - a.length);
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of ctx.items) {
      if (item.surface !== "comment" || item.subtype !== "directive") continue;
      const text = item.text.trim();
      const lower = text.toLowerCase();
      const directive = directives.find((prefix) => lower.startsWith(prefix.toLowerCase()));
      if (directive === undefined) continue;
      if (directiveHasReason(text.slice(directive.length))) continue;
      findings.push(
        findingFromItem(
          "CQ-COM-011",
          item,
          snippet(text.split("\n")[0] ?? text),
          `check suppression "${directive}" without a stated reason`,
          Math.max(0, item.text.indexOf(text.split("\n")[0] ?? "")),
        ),
      );
    }
    return findings;
  },
};
