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
  return ctx.items.filter((item) => surfaces.includes(item.surface));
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
// ---------------------------------------------------------------------------

const BANNER_RUN = /([=\-*_#~^])\1{4,}/;
const AUTHOR_PATTERNS: readonly RegExp[] = [
  /@author\b[^\n]*/i,
  /\bAuthor\s*:[^\n]*/,
  /\bAdded by\s+[^\n]*/i,
  /\bCreated by\s+[^\n]*/i,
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
// CQ-COM-003 — TODO/FIXME/XXX without an issue or bug reference
// ---------------------------------------------------------------------------

const ISSUE_REF = /#\d+|\b[A-Z]{2,}-\d+\b|https?:\/\/\S+/;

export const com003Detector: Detector = {
  ruleId: "CQ-COM-003",
  detect(ctx) {
    const markers = paramStrings("CQ-COM-003", "markers");
    if (markers.length === 0) return [];
    const markerPattern = new RegExp(`\\b(?:${markers.map(escapeRegExp).join("|")})\\b`, "g");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment", "docstring"])) {
      for (const hit of allMatches(item.text, markerPattern)) {
        // Boundary: the issue/bug reference may appear anywhere in the same item text
        // (`TODO: fix #42`, `TODO(PROJ-123): …`). An `@owner`-style mention does not count.
        if (ISSUE_REF.test(item.text)) continue;
        const word = hit.text.toUpperCase();
        findings.push(
          findingFromItem(
            "CQ-COM-003",
            item,
            word,
            `marker "${word}" without an issue or bug reference`,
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
// Boundary: a past-tense change verb fires only in narration position — at the start of the
// comment/line, or after `we`/`I` — so timeless uses ("the cache is updated when …",
// "fixed-point arithmetic") never fire. Phrases and task/step/phase references fire anywhere.
// ---------------------------------------------------------------------------

export const com005Detector: Detector = {
  ruleId: "CQ-COM-005",
  detect(ctx) {
    const phrases = paramStrings("CQ-COM-005", "phrases");
    const verbs = paramStrings("CQ-COM-005", "changeVerbs");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    const phrasePattern =
      phrases.length > 0
        ? new RegExp(`\\b(?:${phrases.map(escapeRegExp).join("|")})\\b`, "i")
        : null;
    const verbList = verbs.map(escapeRegExp).join("|");
    const narrationPatterns: readonly RegExp[] = [
      // Change verb opening the comment or a line: "Changed the parser to …"
      new RegExp(`^\\s*(?:${verbList})\\b[^\\n]{0,60}`, "mi"),
      // First-person narration: "We changed …", "I fixed …"
      new RegExp(`\\b(?:we|I)\\s+(?:now\\s+)?(?:${verbList})\\b[^\\n]{0,60}`, "i"),
      // Session step/task references: "step 2", "phase 1", "task 42", "ODD T3"
      /\bstep\s+\d+\b[^\n]{0,40}/i,
      /\bphase\s+\d+\b[^\n]{0,40}/i,
      /\btask\s+#?\d+\b[^\n]{0,40}/i,
      /\bODD\s+T\d+\b[^\n]{0,40}/i,
    ];
    for (const item of itemsOn(ctx, ["comment", "docstring"])) {
      const hits: { text: string; index: number; kind: string }[] = [];
      if (phrasePattern !== null) {
        for (const hit of allMatches(item.text, new RegExp(phrasePattern.source, "gi"))) {
          hits.push({ ...hit, kind: "session phrase" });
        }
      }
      for (const pattern of narrationPatterns) {
        const hit = firstMatch(item.text, [pattern]);
        if (hit !== null) hits.push({ ...hit, kind: "change narration" });
      }
      hits.sort((a, b) => a.index - b.index);
      const seen = new Set<string>();
      for (const hit of hits) {
        const key = `${hit.index}:${hit.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // "fixed-point" is a compound noun, not the verb "fixed"; the opening-verb pattern
        // requires whitespace or punctuation after the verb form below via \b on \w then a
        // following char that is not a hyphenated continuation handled by exclusion here.
        if (/^fixed-/i.test(hit.text.trim()) && !/^(?:we|i)\s/i.test(hit.text.trim())) continue;
        if (/^fixed\b/i.test(hit.text.trim()) && /^fixed-/i.test(item.text.slice(hit.index))) {
          continue;
        }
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
