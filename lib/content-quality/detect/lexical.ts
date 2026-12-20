/**
 * Lexical objective detectors (proposal section 5, lexical strategy): pattern checks over a
 * content item's text, driven by the catalog `detector.params` (matcher lists live in the
 * catalog, not here). Each rule only considers items on its own surface; when a pattern is
 * ambiguous the detector prefers not to fire and the boundary is documented at the check.
 */

import type { ContentItem } from "../extract/types.ts";
import {
  escapeRegExp,
  findingFromItem,
  paramStrings,
  snippet,
  splitIdentifier,
  stem,
} from "./helpers.ts";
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
// CQ-COM-003 — TODO/FIXME/XXX without owner or issue reference
// ---------------------------------------------------------------------------

const OWNER_OR_REF = /@[A-Za-z][\w-]*|#\d+|\b[A-Z]{2,}-\d+\b|https?:\/\/\S+/;

export const com003Detector: Detector = {
  ruleId: "CQ-COM-003",
  detect(ctx) {
    const markers = paramStrings("CQ-COM-003", "markers");
    if (markers.length === 0) return [];
    const markerPattern = new RegExp(`\\b(?:${markers.map(escapeRegExp).join("|")})\\b`, "g");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment", "docstring"])) {
      for (const hit of allMatches(item.text, markerPattern)) {
        // Boundary: the owner/reference may appear anywhere in the same item text
        // (`TODO(@jon): …`, `TODO: fix #42`). An `@author`-style tag with no name does not count.
        if (OWNER_OR_REF.test(item.text)) continue;
        const word = hit.text.toUpperCase();
        findings.push(
          findingFromItem(
            "CQ-COM-003",
            item,
            word,
            `marker "${word}" without owner or issue reference`,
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

// ---------------------------------------------------------------------------
// CQ-UI-001 / CQ-CLI-001 — internal leak in user-visible copy (shared detector)
// ---------------------------------------------------------------------------

interface LeakHit {
  token: string;
  index: number;
  kind: string;
}

function internalLeakHits(text: string): LeakHit[] {
  // Interpolation spans are code, not prose: `Hello ${userName}` names a variable the
  // template fills, it does not leak an identifier into visible copy. Mask them out
  // (same length, so offsets stay valid) before scanning the prose.
  const prose = text.replace(/\$\{[^}]*\}/g, (span) => " ".repeat(span.length));
  const hits: LeakHit[] = [];
  const push = (pattern: RegExp, kind: (token: string) => string): void => {
    for (const hit of allMatches(prose, pattern)) {
      // Skip tokens embedded in a URL or path-ish run already covered by the path pattern:
      // a snake_case segment inside `https://…/user_id` is part of the URL, not prose.
      const before = prose[hit.index - 1];
      if (before === "/" || before === ".") continue;
      hits.push({ token: hit.text, index: hit.index, kind: kind(hit.text) });
    }
  };
  push(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, (t) => `identifier "${t}"`);
  push(/\b[a-z]+(?:[A-Z][a-z]+)+\b/g, (t) => `identifier "${t}"`);
  push(/\b(?:null|undefined|NaN)\b/g, (t) => `internal literal "${t}"`);
  push(/\b[A-Z][A-Za-z0-9]*(?:Error|Exception)\b/g, (t) => `exception class "${t}"`);
  push(/(?:^|[\s"'(])(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z]{1,10}\b/g, (t) => `file path "${t.trim()}"`);
  push(/\bHTTP\s+\d{3}\b/g, (t) => `HTTP status "${t}"`);
  push(
    /\b(?:status(?:\s+code)?|error code|responded with|returned)\s*(?:is|:|=)?\s*[1-5]\d\d\b/gi,
    (t) => `HTTP status code in "${t.trim()}"`,
  );
  push(/\bat\s+\S+\s*\([^)]*:\d+:\d+\)/g, (t) => `stack token "${snippet(t, 50)}"`);
  push(/\S+\.[A-Za-z]{1,10}:\d+(?::\d+)?\b/g, (t) => `stack token "${t}"`);
  hits.sort((a, b) => a.index - b.index);
  // Drop hits that overlap an earlier (more specific) hit: the stack-token shape
  // `at save (src/save.ts:10:3)` already covers the `src/save.ts:10` inside it.
  const kept: LeakHit[] = [];
  let keptEnd = -1;
  for (const hit of hits) {
    if (hit.index < keptEnd) continue;
    kept.push(hit);
    keptEnd = hit.index + hit.token.length;
  }
  return kept;
}

function makeInternalLeakDetector(ruleId: string, surface: string): Detector {
  return {
    ruleId,
    detect(ctx) {
      const findings: ReturnType<typeof findingFromItem>[] = [];
      for (const item of itemsOn(ctx, [surface])) {
        for (const hit of internalLeakHits(item.text)) {
          const token = hit.token.trim();
          findings.push(findingFromItem(ruleId, item, snippet(token), hit.kind, hit.index));
        }
      }
      return findings;
    },
  };
}

export const ui001Detector: Detector = makeInternalLeakDetector("CQ-UI-001", "ui.copy");
export const cli001Detector: Detector = makeInternalLeakDetector("CQ-CLI-001", "cli.text");

// ---------------------------------------------------------------------------
// CQ-UI-002 — raw error interpolated into a user-visible string
// ---------------------------------------------------------------------------

const RAW_ERROR_PATTERNS: readonly { pattern: RegExp; kind: string }[] = [
  {
    pattern: /\$\{[^}]*\b(?:err|error|exception|e)\s*\.\s*(?:message|stack|code)\b[^}]*\}/,
    kind: "raw error interpolation",
  },
  { pattern: /\b(?:err|error|exception)\s*\.\s*stack\b/, kind: "stack property access" },
  { pattern: /\bString\s*\(\s*(?:err|error|exception)\s*\)/, kind: "raw error stringified" },
  { pattern: /\b(?:err|error)\s*\.\s*code\b/, kind: "raw error code" },
  { pattern: /\$\{[^}]*\b(?:err|error)\b[^}]*\}/, kind: "raw error interpolation" },
];

export const ui002Detector: Detector = {
  ruleId: "CQ-UI-002",
  detect(ctx) {
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["ui.copy"])) {
      for (const { pattern, kind } of RAW_ERROR_PATTERNS) {
        const hit = firstMatch(item.text, [pattern]);
        if (hit !== null) {
          findings.push(
            findingFromItem(
              "CQ-UI-002",
              item,
              snippet(hit.text),
              `${kind} "${snippet(hit.text, 50)}" in a user-visible string`,
              hit.index,
            ),
          );
          break;
        }
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-UI-003 — unfilled placeholder in a shipped literal
// Boundary: a placeholder that a formatting/i18n call will fill is legitimate. When the
// item's adjacent code shows such a call (`format(`, `.format(`, `printf`, `sprintf`,
// `util.format`, `String.format`, `t(`/`i18n.t(`), the detector abstains. `${name}` template
// interpolation is already filled by the language and never fires (the `$` precedes it).
// ---------------------------------------------------------------------------

const FORMATTING_CUE =
  /\bformat\s*\(|\.\s*format\s*\(|printf|sprintf|String\s*\.\s*format|util\s*\.\s*format|\bt\s*\(|i18n\s*\.\s*t\s*\(|gettext|replace\s*\(\s*["']\{/;

const PLACEHOLDER_PATTERNS: readonly { pattern: RegExp; kind: string }[] = [
  { pattern: /(?<!\$)\{\d+\}/g, kind: "numbered placeholder" },
  { pattern: /(?<!\$)\{[A-Za-z_][\w.]*\}/g, kind: "named placeholder" },
  { pattern: /%[sdif]\b/g, kind: "percent placeholder" },
  { pattern: /\bTODO\b/g, kind: "TODO placeholder" },
];

export const ui003Detector: Detector = {
  ruleId: "CQ-UI-003",
  detect(ctx) {
    const shapes = paramStrings("CQ-UI-003", "shapes");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["ui.copy"])) {
      const adjacent = item.context.adjacentCode ?? "";
      if (FORMATTING_CUE.test(adjacent)) continue;
      for (const { pattern, kind } of PLACEHOLDER_PATTERNS) {
        if (pattern.source.includes("TODO") && !shapes.includes("todo-marker")) continue;
        if (pattern.source.includes("\\d") && !shapes.includes("numbered-placeholder")) continue;
        const hit = firstMatch(item.text, [pattern]);
        if (hit !== null) {
          findings.push(
            findingFromItem(
              "CQ-UI-003",
              item,
              snippet(hit.text),
              `${kind} "${hit.text}" in a shipped literal`,
              hit.index,
            ),
          );
          break;
        }
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-UI-004 — generic failure phrase with no cause or next step
// ---------------------------------------------------------------------------

const CAUSE_CUE =
  /\bbecause\b|\bdue to\b|\bcaused by\b|\bsince\b|\bwhen\b[^.]{0,40}\b(?:fail|timed out|expired|denied)\b/i;
const NEXT_STEP_CUE =
  /\b(?:try|please|check|visit|contact|retry|ensure|make sure|run|verify|see|sign in|log in|reload)\b/i;

export const ui004Detector: Detector = {
  ruleId: "CQ-UI-004",
  detect(ctx) {
    const phrases = paramStrings("CQ-UI-004", "phrases");
    if (phrases.length === 0) return [];
    const pattern = new RegExp(`\\b(?:${phrases.map(escapeRegExp).join("|")})\\b`, "i");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["ui.copy"])) {
      const hit = firstMatch(item.text, [pattern]);
      if (hit === null) continue;
      if (CAUSE_CUE.test(item.text) || NEXT_STEP_CUE.test(item.text)) continue;
      findings.push(
        findingFromItem(
          "CQ-UI-004",
          item,
          snippet(hit.text),
          `generic failure phrase "${snippet(hit.text, 40)}" with no cause or next step`,
          hit.index,
        ),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-CLI-002 — CLI error with neither a cause nor a next command
// Heuristic (conservative, suspect): fires only on error/stderr items whose text carries an
// error signal (error/fail/invalid/unable/cannot/denied/not found/expired/timed out) and
// neither a cause cue (`because`, `due to`, `caused by`, `since`) nor a next-step cue from the
// catalog params. Help/status/log items never fire.
// ---------------------------------------------------------------------------

const ERROR_SIGNAL =
  /\b(?:error|failed?|failure|invalid|unable|cannot|can't|denied|not found|expired|timed out|refused|missing)\b/i;

export const cli002Detector: Detector = {
  ruleId: "CQ-CLI-002",
  detect(ctx) {
    const causeCues = paramStrings("CQ-CLI-002", "causeCues");
    const nextStepCues = paramStrings("CQ-CLI-002", "nextStepCues");
    const causePattern = new RegExp(
      `\\b(?:${(causeCues.length > 0 ? causeCues : ["because", "due to", "caused by"]).map(escapeRegExp).join("|")})\\b`,
      "i",
    );
    const nextPattern = new RegExp(
      `\\b(?:${(nextStepCues.length > 0 ? nextStepCues : ["try", "run", "check"]).map(escapeRegExp).join("|")})\\b`,
      "i",
    );
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["cli.text"])) {
      const isErrorItem =
        item.subtype === "error" ||
        item.context.anchorKind === "error" ||
        item.context.anchorKind === "stderr";
      if (!isErrorItem) continue;
      if (!ERROR_SIGNAL.test(item.text)) continue;
      if (causePattern.test(item.text) || nextPattern.test(item.text)) continue;
      findings.push(
        findingFromItem(
          "CQ-CLI-002",
          item,
          snippet(item.text, 60),
          "error text states neither a cause nor a next command",
          0,
        ),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-TOOL-002 — tool/parameter description only restates the identifier
// Boundary: fires only when a candidate name is identifiable — the item's enclosing symbol,
// a `name: "…"` literal in the adjacent code, or a schema `name` near the description in the
// hunk text. Without a name there is nothing to restate, so the detector abstains.
// ---------------------------------------------------------------------------

function candidateNames(ctx: DetectContext, item: ContentItem): string[] {
  const names: string[] = [];
  const add = (name: string | undefined): void => {
    if (name !== undefined && name !== "" && !names.includes(name)) names.push(name);
  };
  // Nearest schema `name: "…"` and the enclosing property key, from the hunk text: the
  // description string's own occurrence is quoted in the source, so search for that.
  const trimmed = item.text.trim();
  for (const hunk of ctx.hunks) {
    if (hunk.file !== item.location.file) continue;
    const source = hunk.newText ?? hunk.added;
    const quoted = [`"${trimmed}"`, `'${trimmed}'`, `\`${trimmed}\``];
    let at = -1;
    for (const form of quoted) {
      at = source.indexOf(form);
      if (at >= 0) break;
    }
    if (at < 0) at = source.indexOf(trimmed);
    if (at < 0) continue;
    const window = source.slice(Math.max(0, at - 600), at);
    const nameMatches = [...window.matchAll(/\bname["']?\s*:\s*["']([^"']+)["']/g)];
    add(nameMatches[nameMatches.length - 1]?.[1]);
    const keyMatches = [
      ...window.matchAll(/["']?([A-Za-z_][\w-]*)["']?\s*:\s*\{[^{}]*\bdescription\s*:/g),
    ];
    add(keyMatches[keyMatches.length - 1]?.[1]);
    break;
  }
  const adjacent = item.context.adjacentCode ?? "";
  add(adjacent.match(/\bname["']?\s*:\s*["']([^"']+)["']/)?.[1]);
  add(item.context.enclosingSymbol);
  return names;
}

export const tool002Detector: Detector = {
  ruleId: "CQ-TOOL-002",
  detect(ctx) {
    const generic = new Set(paramStrings("CQ-TOOL-002", "genericWords").map((word) => stem(word)));
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["agent.tool"])) {
      const names = candidateNames(ctx, item);
      if (names.length === 0) continue;
      const nameTokens = new Set(names.flatMap((name) => splitIdentifier(name).map(stem)));
      const words = item.text.toLowerCase().match(/[a-z][a-z0-9]*/g) ?? [];
      const informative = words
        .map(stem)
        .filter((word) => word.length > 1 && !generic.has(word) && !nameTokens.has(word));
      if (informative.length > 0) continue;
      findings.push(
        findingFromItem(
          "CQ-TOOL-002",
          item,
          snippet(item.text, 60),
          `description only restates the identifier "${names[0] ?? ""}"`,
          0,
        ),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-TOOL-003 — result text returns raw internal ids / status enums
// ---------------------------------------------------------------------------

const TOOL003_PATTERNS: readonly { pattern: RegExp; kind: (token: string) => string }[] = [
  { pattern: /\b\w*_id\b/g, kind: (t) => `raw internal id "${t}"` },
  { pattern: /\buuid\b/gi, kind: (t) => `raw internal id "${t}"` },
  {
    pattern: /\bstatus\s*(?::|=)\s*["']?[A-Z][A-Z0-9_]{2,}["']?/g,
    kind: (t) => `status enum "${t.trim()}"`,
  },
  {
    pattern: /["'][A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+["']/g,
    kind: (t) => `status enum ${t}`,
  },
];

export const tool003Detector: Detector = {
  ruleId: "CQ-TOOL-003",
  detect(ctx) {
    const shapes = paramStrings("CQ-TOOL-003", "shapes");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["agent.tool"])) {
      for (const { pattern, kind } of TOOL003_PATTERNS) {
        if (pattern.source.includes("_id") && !shapes.includes("raw-internal-id")) continue;
        if (pattern.source.includes("status") && !shapes.includes("status-enum")) continue;
        const hit = firstMatch(item.text, [pattern]);
        if (hit !== null) {
          findings.push(
            findingFromItem("CQ-TOOL-003", item, snippet(hit.text), kind(hit.text), hit.index),
          );
          break;
        }
      }
    }
    return findings;
  },
};
