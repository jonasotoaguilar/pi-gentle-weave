/**
 * Relational / consistency detectors (proposal section 5, relational + consistency
 * strategies): checks that relate an item to adjacent code, to sibling items, to the
 * file's other docstrings, to edit hunks, or to other documents. Every threshold and
 * vocabulary list lives in the catalog `detector.params`; a detector abstains whenever
 * the context it needs (`adjacentCode`, `readFile`, `otherDocs`, sibling docstrings)
 * is absent or the pattern is ambiguous. Pure and synchronous: no I/O, no Pi imports.
 */

import { parseMarkdown } from "../extract/docs.ts";
import { profileForPath } from "../extract/languages.ts";
import { scan } from "../extract/lexer.ts";
import type { ContentItem } from "../extract/types.ts";
import { RULES_BY_ID } from "../policy/catalog.ts";
import {
  escapeRegExp,
  findingFromItem,
  paramStrings,
  snippet,
  splitIdentifier,
  stem,
} from "./helpers.ts";
import type { DetectContext, Detector, Finding } from "./types.ts";

function paramNumber(ruleId: string, key: string, fallback: number): number {
  const value = RULES_BY_ID[ruleId]?.detector.params[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stemSet(words: readonly string[]): Set<string> {
  return new Set(words.map((word) => stem(word.toLowerCase())));
}

function itemsOn(ctx: DetectContext, surfaces: readonly string[]): ContentItem[] {
  return ctx.items.filter((item) => surfaces.includes(item.surface));
}

/** First informative line of an item, trimmed of comment/doc decoration. */
function firstPhrase(text: string): string {
  for (const line of text.split("\n")) {
    const cleaned = line
      .replace(/^\s*(?:\*\/?|#+|\/\/+)?\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned !== "") return snippet(cleaned, 80);
  }
  return snippet(text, 80);
}

function phraseIndex(item: ContentItem): number {
  const phrase = firstPhrase(item.text);
  const at = item.text.indexOf(phrase.replace(/…$/, ""));
  return Math.max(at, 0);
}

/**
 * Meaningful content tokens of a text, in first-appearance order: identifiers are split
 * on camelCase/snake_case, stemmed, and stop words plus language keywords are removed.
 */
function contentTokens(
  text: string,
  stop: ReadonlySet<string>,
  keywords: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
    for (const part of splitIdentifier(match[0])) {
      const token = stem(part);
      if (token.length < 2 || stop.has(token) || keywords.has(token) || seen.has(token)) continue;
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

function tokenSets(ruleId: string): { stop: Set<string>; keywords: Set<string> } {
  return {
    stop: stemSet(paramStrings(ruleId, "stopWords")),
    keywords: stemSet(paramStrings(ruleId, "languageKeywords")),
  };
}

function finding(
  ruleId: string,
  surface: Finding["surface"],
  file: string,
  startLine: number,
  match: string,
  evidence: string,
): Finding {
  return {
    ruleId,
    surface,
    file,
    startLine,
    endLine: startLine,
    match: match.trim() === "" ? "…" : snippet(match),
    evidence: evidence.trim() === "" ? "matched text" : evidence,
    itemId: `${file}:${startLine}:${surface}`,
  };
}

// ---------------------------------------------------------------------------
// Signature parsing shared by CQ-DST-002 / CQ-DST-003
// ---------------------------------------------------------------------------

interface SignatureInfo {
  found: boolean;
  params: string[];
  hasReturnType: boolean;
  /** Segment from the declaration name through the closing paren and return type. */
  segment: string;
  tokens: Set<string>;
}

function sourceTextsFor(ctx: DetectContext, file: string): string[] {
  const sources: string[] = [];
  const read = ctx.readFile?.(file);
  if (read !== null && read !== undefined && read !== "") sources.push(read);
  for (const hunk of ctx.hunks) {
    if (hunk.file !== file) continue;
    const text = hunk.newText ?? hunk.added;
    if (text !== "" && !sources.includes(text)) sources.push(text);
  }
  return sources;
}

/** Declaration signature text: `adjacentCode` when usable, else the declaration line in file/hunk text. */
function signatureTextFor(ctx: DetectContext, item: ContentItem): string {
  const name = item.context.enclosingSymbol ?? "";
  const adjacent = item.context.adjacentCode ?? "";
  if (
    adjacent.includes("(") &&
    (name === "" || adjacent.includes(name)) &&
    !adjacent.trimStart().startsWith("return")
  ) {
    return adjacent;
  }
  if (adjacent.includes("(") && name === "") return adjacent;
  for (const source of sourceTextsFor(ctx, item.location.file)) {
    const lines = source.split("\n");
    // Prefer the declaration nearest before the item (Python), then any declaration.
    let foundAt = -1;
    for (let idx = Math.min(item.location.startLine - 1, lines.length) - 1; idx >= 0; idx--) {
      const line = lines[idx] ?? "";
      if (line.includes(`${name}(`) || line.includes(`${name} (`)) {
        foundAt = idx;
        break;
      }
      if (/\b(?:def|function|func|fn)\b/.test(line) && line.includes("(")) break;
    }
    if (foundAt < 0) {
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx] ?? "";
        if (name !== "" && (line.includes(`${name}(`) || line.includes(`${name} (`))) {
          foundAt = idx;
          break;
        }
      }
    }
    if (foundAt >= 0) {
      const collected: string[] = [];
      for (let idx = foundAt; idx < lines.length && collected.length < 5; idx++) {
        const line = lines[idx] ?? "";
        collected.push(line);
        const joined = collected.join("\n");
        if (joined.includes(")") || /:\s*$/.test(line.trim())) break;
        if (line.trim() === "") break;
      }
      return collected.join("\n");
    }
  }
  return adjacent;
}

function matchingParen(text: string, openAt: number): number {
  let depth = 0;
  for (let idx = openAt; idx < text.length; idx++) {
    const ch = text[idx] ?? "";
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return idx;
    }
  }
  return -1;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let angle = 0;
  let current = "";
  for (let idx = 0; idx < text.length; idx++) {
    const ch = text[idx] ?? "";
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "<") angle++;
    else if (ch === ">" && angle > 0) angle--;
    if (ch === "," && depth === 0 && angle === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim() !== "") parts.push(current);
  return parts;
}

const PARAM_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "readonly",
  "static",
  "final",
  "async",
  "abstract",
  "override",
  "virtual",
  "synchronized",
]);

function parseSignature(text: string, name: string): SignatureInfo {
  const empty: SignatureInfo = {
    found: false,
    params: [],
    hasReturnType: false,
    segment: "",
    tokens: new Set(),
  };
  const openAt = text.indexOf("(");
  if (openAt < 0) return empty;
  const closeAt = matchingParen(text, openAt);
  if (closeAt < 0) return empty;

  const inner = text.slice(openAt + 1, closeAt);
  const params: string[] = [];
  for (const segment of splitTopLevel(inner)) {
    const trimmed = segment.trim().replace(/^\.\.\./, "");
    if (trimmed === "") continue;
    const words = trimmed.match(/[A-Za-z_$][\w$]*/g) ?? [];
    let paramName: string | undefined;
    for (const word of words) {
      if (PARAM_MODIFIERS.has(word)) continue;
      paramName = word;
      break;
    }
    if (paramName === undefined || paramName === "self" || paramName === "cls") continue;
    params.push(paramName);
  }

  // Signature segment: from the declaration name (when present) to a terminator after `)`.
  const nameAt = name !== "" ? text.lastIndexOf(name, openAt) : -1;
  const segmentStart = Math.max(nameAt, 0);
  let segmentEnd = closeAt + 1;
  const rest = text.slice(closeAt + 1);
  const terminator = rest.search(/[{;=]/);
  let restSegment = terminator >= 0 ? rest.slice(0, terminator) : rest.slice(0, 200);
  if (terminator < 0) {
    const newlineAt = restSegment.indexOf("\n");
    if (newlineAt >= 0) restSegment = restSegment.slice(0, newlineAt);
  }
  segmentEnd += restSegment.length;
  const segment = text.slice(segmentStart, segmentEnd);
  const restTrimmed = restSegment.trim();
  const hasReturnType =
    /^:\s*\S/.test(restTrimmed) ||
    /^->\s*\S/.test(restTrimmed) ||
    (/^[A-Za-z(]/.test(restTrimmed) && restTrimmed !== "");

  const keywords = stemSet(paramStrings("CQ-COM-004", "languageKeywords"));
  const tokens = new Set<string>();
  for (const token of contentTokens(segment, new Set(), keywords)) tokens.add(token);
  if (name !== "") for (const part of splitIdentifier(name)) tokens.add(stem(part));
  return { found: true, params, hasReturnType, segment, tokens };
}

function signatureOf(ctx: DetectContext, item: ContentItem): SignatureInfo {
  return parseSignature(signatureTextFor(ctx, item), item.context.enclosingSymbol ?? "");
}

// ---------------------------------------------------------------------------
// CQ-COM-004 — comment only restates the adjacent code (redundancy evaluator)
// Boundary: a rationale marker anywhere in the comment (because, assumes, invariant,
// unit, range, …) means the comment states a reason or constraint, so it never fires.
// ---------------------------------------------------------------------------

export const com004Detector: Detector = {
  ruleId: "CQ-COM-004",
  detect(ctx) {
    const markers = paramStrings("CQ-COM-004", "rationaleMarkers").map((m) => m.toLowerCase());
    const markerPatterns = markers.map((m) => new RegExp(`\\b${escapeRegExp(m)}\\b`, "i"));
    const minTokens = paramNumber("CQ-COM-004", "minContentTokens", 3);
    const coverage = paramNumber("CQ-COM-004", "coverageThreshold", 0.8);
    const { stop, keywords } = tokenSets("CQ-COM-004");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment"])) {
      const adjacent = item.context.adjacentCode ?? "";
      if (adjacent.trim() === "") continue;
      if (markerPatterns.some((pattern) => pattern.test(item.text))) continue;
      const content = contentTokens(item.text, stop, keywords);
      if (content.length < minTokens) continue;
      const codeSet = new Set(contentTokens(adjacent, stop, keywords));
      const shared = content.filter((token) => codeSet.has(token));
      if (shared.length / content.length < coverage) continue;
      findings.push(
        findingFromItem(
          "CQ-COM-004",
          item,
          firstPhrase(item.text),
          `shares ${shared.map((token) => `"${token}"`).join(", ")} with the adjacent code and states no rationale`,
          phraseIndex(item),
        ),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-COM-006 — comment names a symbol outside its scope
// Boundary: abstains without `readFile`. A candidate counts as in-scope when it appears
// anywhere in the file outside the comment's own lines, or is (part of) the enclosing
// symbol's name. Backticked / camelCase / snake_case shapes only; common English words
// from the catalog are never candidates.
// ---------------------------------------------------------------------------

export const com006Detector: Detector = {
  ruleId: "CQ-COM-006",
  detect(ctx) {
    if (ctx.readFile === undefined) return [];
    const common = new Set(paramStrings("CQ-COM-006", "commonWords").map((w) => w.toLowerCase()));
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment"])) {
      const fileText = ctx.readFile(item.location.file);
      if (fileText === null || fileText === "") continue;
      const outside = fileText
        .split("\n")
        .filter((_, idx) => idx + 1 < item.location.startLine || idx + 1 > item.location.endLine)
        .join("\n");
      const enclosing = item.context.enclosingSymbol ?? "";
      const enclosingParts = new Set(splitIdentifier(enclosing).map(stem));

      const candidates: { name: string; index: number }[] = [];
      const seen = new Set<string>();
      const collect = (name: string, _index: number): void => {
        if (seen.has(name)) return;
        seen.add(name);
        candidates.push({ name, index: _index });
      };
      for (const match of item.text.matchAll(/`([^`\n]+)`/g)) {
        const name = (match[1] ?? "").trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name)) collect(name, match.index ?? 0);
      }
      for (const match of item.text.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)) {
        collect(match[0], match.index ?? 0);
      }
      for (const match of item.text.matchAll(/\b[a-z]+(?:[A-Z][a-z0-9]*)+\b/g)) {
        collect(match[0], match.index ?? 0);
      }
      candidates.sort((a, b) => a.index - b.index);

      for (const { name, index } of candidates) {
        if (common.has(name.toLowerCase()) || common.has(stem(name.toLowerCase()))) continue;
        if (name === enclosing) continue;
        const nameParts = splitIdentifier(name).map(stem);
        if (nameParts.length > 0 && nameParts.every((part) => enclosingParts.has(part))) continue;
        const elsewhere = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);
        if (elsewhere.test(outside)) continue;
        findings.push(
          findingFromItem(
            "CQ-COM-006",
            item,
            name,
            `"${name}" does not appear in ${item.location.file} outside this comment` +
              (enclosing !== "" ? ` (enclosing symbol "${enclosing}")` : ""),
            index,
          ),
        );
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-COM-007 — docstring and its attached comment state the same fact
// Pairing: same enclosing symbol, or spans within the catalog line window. The finding
// lands on the comment (catalog surface `comment`).
// ---------------------------------------------------------------------------

export const com007Detector: Detector = {
  ruleId: "CQ-COM-007",
  detect(ctx) {
    const threshold = paramNumber("CQ-COM-007", "jaccardThreshold", 0.6);
    const minTokens = paramNumber("CQ-COM-007", "minTokens", 3);
    const window = paramNumber("CQ-COM-007", "lineWindow", 10);
    const { stop, keywords } = tokenSets("CQ-COM-007");
    const docstrings = itemsOn(ctx, ["docstring"]);
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const comment of itemsOn(ctx, ["comment"])) {
      const commentTokens = contentTokens(comment.text, stop, keywords);
      if (commentTokens.length < minTokens) continue;
      let best: { doc: ContentItem; shared: string[]; jaccard: number } | null = null;
      for (const doc of docstrings) {
        if (doc.location.file !== comment.location.file) continue;
        const sameScope =
          comment.context.enclosingSymbol !== undefined &&
          comment.context.enclosingSymbol === doc.context.enclosingSymbol;
        const gap =
          comment.location.startLine > doc.location.endLine
            ? comment.location.startLine - doc.location.endLine
            : doc.location.startLine > comment.location.endLine
              ? doc.location.startLine - comment.location.endLine
              : 0;
        if (!sameScope && gap > window) continue;
        const docTokens = contentTokens(doc.text, stop, keywords);
        if (docTokens.length < minTokens) continue;
        const docSet = new Set(docTokens);
        const shared = commentTokens.filter((token) => docSet.has(token));
        const union = new Set([...commentTokens, ...docTokens]).size;
        const jaccard = union === 0 ? 0 : shared.length / union;
        if (jaccard < threshold) continue;
        if (best === null || jaccard > best.jaccard) best = { doc, shared, jaccard };
      }
      if (best === null) continue;
      const symbol = comment.context.enclosingSymbol ?? best.doc.context.enclosingSymbol ?? "";
      findings.push(
        findingFromItem(
          "CQ-COM-007",
          comment,
          firstPhrase(comment.text),
          `shares ${best.shared.map((token) => `"${token}"`).join(", ")} with the attached docstring` +
            (symbol !== "" ? ` for "${symbol}"` : "") +
            ` (token similarity ${best.jaccard.toFixed(2)})`,
          phraseIndex(comment),
        ),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-DST-001 — docstring unchanged while identifiers beside it changed
// Drives from hunks with both oldText and newText. Identifier deltas are computed on
// comment-masked code (lexer comments and Python docstrings masked), so comment-only
// and whitespace-only edits have no delta and never fire. A docstring that mentions
// any added/removed identifier name (or all of its split parts) is left alone.
// Boundary: line-comment docstrings in Go/Rust are handled when the lexer groups them
// as doc-line comments; plain leading comments are not treated as docstrings here.
// ---------------------------------------------------------------------------

interface DocSpan {
  raw: string;
  text: string;
  startLine: number;
}

function docstringSpans(text: string, file: string): DocSpan[] {
  const profile = profileForPath(file);
  const spans: DocSpan[] = [];
  if (profile === null || profile.markup === "markdown") {
    for (const match of text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
      spans.push({
        raw: match[0],
        text: match[0],
        startLine: text.slice(0, match.index ?? 0).split("\n").length,
      });
    }
    return spans;
  }
  const scanned = scan(profile, text);
  for (const comment of scanned.comments) {
    if (comment.form !== "doc-block" && comment.form !== "doc-line") continue;
    spans.push({
      raw: text.slice(comment.startOffset, comment.endOffset),
      text: comment.text,
      startLine: comment.startLine,
    });
  }
  for (const stringItem of scanned.strings) {
    if (stringItem.isDocstring !== true) continue;
    spans.push({
      raw: text.slice(stringItem.startOffset, stringItem.endOffset),
      text: stringItem.text,
      startLine: stringItem.startLine,
    });
  }
  spans.sort((a, b) => a.startLine - b.startLine);
  return spans;
}

function maskCommentsAndDocstrings(text: string, file: string): string {
  const profile = profileForPath(file);
  if (profile === null || profile.markup === "markdown") return text;
  const scanned = scan(profile, text);
  const chars = text.split("");
  const mask = (start: number, end: number): void => {
    for (let idx = start; idx < end && idx < chars.length; idx++) {
      if (chars[idx] !== "\n") chars[idx] = " ";
    }
  };
  for (const comment of scanned.comments) mask(comment.startOffset, comment.endOffset);
  for (const stringItem of scanned.strings) {
    if (stringItem.isDocstring === true) mask(stringItem.startOffset, stringItem.endOffset);
  }
  return chars.join("");
}

function codeIdentifiers(text: string, keywords: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const name = match[0];
    if (name.length < 2 || keywords.has(name.toLowerCase()) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function mentionsIdentifier(docText: string, name: string): boolean {
  const exact = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);
  if (exact.test(docText)) return true;
  const docWords = new Set(
    (docText.toLowerCase().match(/[a-z][a-z0-9]*/g) ?? []).map((word) => word),
  );
  const parts = splitIdentifier(name);
  return parts.length > 1 && parts.every((part) => docWords.has(part));
}

export const dst001Detector: Detector = {
  ruleId: "CQ-DST-001",
  detect(ctx) {
    const keywords = new Set(paramStrings("CQ-DST-001", "keywords").map((w) => w.toLowerCase()));
    const findings: Finding[] = [];
    for (const hunk of ctx.hunks) {
      const oldText = hunk.oldText;
      const newText = hunk.newText ?? hunk.added;
      if (oldText === undefined || newText === undefined || oldText === newText) continue;
      const oldIds = codeIdentifiers(maskCommentsAndDocstrings(oldText, hunk.file), keywords);
      const newIds = codeIdentifiers(maskCommentsAndDocstrings(newText, hunk.file), keywords);
      const oldSet = new Set(oldIds);
      const newSet = new Set(newIds);
      const added = newIds.filter((name) => !oldSet.has(name));
      const removed = oldIds.filter((name) => !newSet.has(name));
      if (added.length === 0 && removed.length === 0) continue;
      const oldRaws = new Set(docstringSpans(oldText, hunk.file).map((span) => span.raw));
      for (const span of docstringSpans(newText, hunk.file)) {
        if (!oldRaws.has(span.raw)) continue;
        const changed = [...added, ...removed];
        if (changed.some((name) => mentionsIdentifier(span.text, name))) continue;
        const parts: string[] = [];
        if (added.length > 0) parts.push(`added: ${added.map((n) => `"${n}"`).join(", ")}`);
        if (removed.length > 0) parts.push(`removed: ${removed.map((n) => `"${n}"`).join(", ")}`);
        findings.push(
          finding(
            "CQ-DST-001",
            "docstring",
            hunk.file,
            span.startLine,
            firstPhrase(span.text),
            `docstring is unchanged while code identifiers changed (${parts.join("; ")})`,
          ),
        );
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-DST-002 — docstring omits a section its siblings consistently use
// Convention inference: a section (params / returns) counts as convention when at
// least `minSiblings` sibling docstrings of the same file exhibit it. Sibling
// docstrings come from the changed items plus, when `readFile` (or a hunk text) is
// available, docstring spans scanned from the file text. A section is only required
// when the signature declares it (parameters present / explicit return type); the
// errors section is never required because a signature does not declare thrown types.
// ---------------------------------------------------------------------------

function sectionsOf(text: string): Set<string> {
  const sections = new Set<string>();
  if (
    /@(?:param|arg|argument)\b/.test(text) ||
    /^\s*(?:Args|Arguments|Parameters|Params)\s*:/m.test(text) ||
    /^\s*Parameters\s*$/m.test(text)
  ) {
    sections.add("params");
  }
  if (
    /@returns?\b/.test(text) ||
    /^\s*Returns?\s*:/m.test(text) ||
    /^\s*Returns?\s*$/m.test(text) ||
    /^\s*Return\s+value\s*:/im.test(text)
  ) {
    sections.add("returns");
  }
  return sections;
}

function siblingDocstringTexts(ctx: DetectContext, item: ContentItem): string[] {
  const texts: string[] = [];
  const seen = new Set<string>();
  const keyOf = (text: string): string => text.trim().replace(/\s+/g, " ");
  const add = (text: string): void => {
    const key = keyOf(text);
    if (key === "" || seen.has(key)) return;
    seen.add(key);
    texts.push(text);
  };
  for (const other of ctx.items) {
    if (other === item || other.surface !== "docstring") continue;
    if (other.location.file !== item.location.file) continue;
    add(other.text);
  }
  const profile = profileForPath(item.location.file);
  if (profile !== null && profile.markup !== "markdown") {
    for (const source of sourceTextsFor(ctx, item.location.file)) {
      const scanned = scan(profile, source);
      for (const comment of scanned.comments) {
        const isDoc =
          comment.form === "doc-block" ||
          comment.form === "doc-line" ||
          (profile.attachedLineCommentsAreDoc === true && comment.form === "line");
        if (!isDoc) continue;
        // The item's own span dedupes against the items pass/final filter by text.
        add(comment.text);
      }
      for (const stringItem of scanned.strings) {
        if (stringItem.isDocstring !== true) continue;
        add(stringItem.text);
      }
    }
  }
  // The current docstring's own text must never count as a sibling.
  return texts.filter((text) => keyOf(text) !== keyOf(item.text));
}

export const dst002Detector: Detector = {
  ruleId: "CQ-DST-002",
  detect(ctx) {
    const minSiblings = paramNumber("CQ-DST-002", "minSiblings", 2);
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["docstring"])) {
      const signature = signatureOf(ctx, item);
      if (!signature.found) continue;
      const siblings = siblingDocstringTexts(ctx, item);
      const counts = { params: 0, returns: 0 };
      for (const text of siblings) {
        const sections = sectionsOf(text);
        if (sections.has("params")) counts.params++;
        if (sections.has("returns")) counts.returns++;
      }
      const own = sectionsOf(item.text);
      const missing: { section: string; count: number }[] = [];
      if (signature.params.length > 0 && counts.params >= minSiblings && !own.has("params")) {
        missing.push({ section: "params", count: counts.params });
      }
      if (signature.hasReturnType && counts.returns >= minSiblings && !own.has("returns")) {
        missing.push({ section: "returns", count: counts.returns });
      }
      if (missing.length === 0) continue;
      const evidence = missing
        .map(
          (entry) =>
            `sibling docstrings use a ${entry.section} section (${entry.count} siblings) but this docstring omits it`,
        )
        .join("; ");
      findings.push(
        findingFromItem("CQ-DST-002", item, firstPhrase(item.text), evidence, phraseIndex(item)),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-DST-003 — docstring only restates the signature
// After removing the declaration name, parameter names, type names and generic
// restatement verbs (catalog), no informative token may remain for the finding to
// fire. Genuine contract words (constraints, side effects, units, errors) remain
// informative and suppress it. Abstains when no signature can be located.
// ---------------------------------------------------------------------------

export const dst003Detector: Detector = {
  ruleId: "CQ-DST-003",
  detect(ctx) {
    const { stop, keywords } = tokenSets("CQ-DST-003");
    const generic = stemSet(paramStrings("CQ-DST-003", "genericWords"));
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["docstring"])) {
      const signature = signatureOf(ctx, item);
      if (!signature.found) continue;
      const informative = contentTokens(item.text, stop, keywords).filter(
        (token) => !signature.tokens.has(token) && !generic.has(token),
      );
      if (informative.length > 0) continue;
      const name = item.context.enclosingSymbol ?? "";
      findings.push(
        findingFromItem(
          "CQ-DST-003",
          item,
          firstPhrase(item.text),
          `adds no contract beyond the signature${name !== "" ? ` of "${name}"` : ""}; only signature and generic words remain`,
          phraseIndex(item),
        ),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-UI-005 — variant term used beside the profile's declared term
// Fires only when both the declared term and a variant appear across the changed
// set's user-facing texts (items plus their siblingTexts). Off by default (preference).
// ---------------------------------------------------------------------------

export const ui005Detector: Detector = {
  ruleId: "CQ-UI-005",
  detect(ctx) {
    const uiItems = itemsOn(ctx, ["ui.copy"]);
    if (uiItems.length === 0) return [];
    const pool: string[] = [];
    for (const item of uiItems) {
      pool.push(item.text);
      for (const sibling of item.context.siblingTexts ?? []) pool.push(sibling);
    }
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const [term, variants] of Object.entries(ctx.profile.terminology)) {
      if (term.trim() === "") continue;
      const termPattern = new RegExp(`\\b${escapeRegExp(term)}\\b`, "i");
      if (!pool.some((text) => termPattern.test(text))) continue;
      for (const variant of variants) {
        if (variant.trim() === "" || variant.toLowerCase() === term.toLowerCase()) continue;
        const variantPattern = new RegExp(`\\b${escapeRegExp(variant)}\\b`, "i");
        for (const item of uiItems) {
          const hit = variantPattern.exec(item.text);
          if (hit === null) continue;
          findings.push(
            findingFromItem(
              "CQ-UI-005",
              item,
              hit[0],
              `uses variant "${variant}" beside the declared term "${term}"`,
              hit.index,
            ),
          );
        }
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-UI-006 — casing minority among sibling UI labels
// Sentence case and title case are classified per multi-word label; single words and
// labels with capitalized non-initial words are ambiguous and excluded. Abstains
// below `minLabels` classifiable siblings and on a tie (no majority). Off by default.
// ---------------------------------------------------------------------------

type LabelCasing = "title case" | "sentence case";

function classifyCasing(text: string): LabelCasing | null {
  const words = text.trim().match(/[\p{L}][\p{L}\p{N}'’-]*/gu) ?? [];
  if (words.length < 2) return null;
  const isCapitalized = (word: string): boolean =>
    /^[A-Z][a-z0-9'’-]*(?:-[A-Za-z][a-z0-9'’-]*)?$/u.test(word);
  const isLower = (word: string): boolean => /^[a-z][a-z0-9'’-]*/u.test(word);
  if (words.every((word) => isCapitalized(word))) return "title case";
  if (isCapitalized(words[0] ?? "") && words.slice(1).every((word) => isLower(word))) {
    return "sentence case";
  }
  return null;
}

export const ui006Detector: Detector = {
  ruleId: "CQ-UI-006",
  detect(ctx) {
    const minLabels = paramNumber("CQ-UI-006", "minLabels", 3);
    const byFile = new Map<string, ContentItem[]>();
    for (const item of itemsOn(ctx, ["ui.copy"])) {
      const list = byFile.get(item.location.file) ?? [];
      list.push(item);
      byFile.set(item.location.file, list);
    }
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const items of byFile.values()) {
      const classified: { item: ContentItem; casing: LabelCasing }[] = [];
      for (const item of items) {
        const casing = classifyCasing(item.text);
        if (casing !== null) classified.push({ item, casing });
      }
      if (classified.length < minLabels) continue;
      const title = classified.filter((entry) => entry.casing === "title case").length;
      const sentence = classified.length - title;
      if (title === sentence) continue;
      const majority: LabelCasing = title > sentence ? "title case" : "sentence case";
      const majorityCount = Math.max(title, sentence);
      for (const entry of classified) {
        if (entry.casing === majority) continue;
        findings.push(
          findingFromItem(
            "CQ-UI-006",
            entry.item,
            snippet(entry.item.text, 60),
            `${entry.casing} differs from the sibling majority (${majority}, ${majorityCount} labels)`,
            0,
          ),
        );
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-DOC-002 — paragraph duplicated across docs (shingle similarity)
// Skipped entirely when `otherDocs` is absent. Conservative catalog threshold:
// word 3-shingles, Jaccard at or above the param, paragraphs of at least `minWords`.
// ---------------------------------------------------------------------------

function wordList(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function shingleSet(words: readonly string[], size: number): Set<string> {
  const set = new Set<string>();
  for (let idx = 0; idx + size <= words.length; idx++) {
    set.add(words.slice(idx, idx + size).join(" "));
  }
  return set;
}

export const doc002Detector: Detector = {
  ruleId: "CQ-DOC-002",
  detect(ctx) {
    const otherDocs = ctx.otherDocs;
    if (otherDocs === undefined || otherDocs.length === 0) return [];
    const shingleSize = Math.max(1, Math.floor(paramNumber("CQ-DOC-002", "shingleSize", 3)));
    const threshold = paramNumber("CQ-DOC-002", "similarityThreshold", 0.6);
    const minWords = paramNumber("CQ-DOC-002", "minWords", 8);
    const others: { file: string; shingles: Set<string> }[] = [];
    for (const doc of otherDocs) {
      const structure = parseMarkdown(doc.file, doc.text, () => true);
      for (const paragraph of structure.paragraphs) {
        const words = wordList(paragraph.text);
        if (words.length < minWords) continue;
        others.push({ file: doc.file, shingles: shingleSet(words, shingleSize) });
      }
    }
    if (others.length === 0) return [];
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["docs"])) {
      const words = wordList(item.text);
      if (words.length < minWords) continue;
      const mine = shingleSet(words, shingleSize);
      if (mine.size === 0) continue;
      let best: { file: string; similarity: number } | null = null;
      for (const other of others) {
        if (other.file === item.location.file) continue;
        let shared = 0;
        for (const shingle of mine) if (other.shingles.has(shingle)) shared++;
        const union = mine.size + other.shingles.size - shared;
        const similarity = union === 0 ? 0 : shared / union;
        if (best === null || similarity > best.similarity) best = { file: other.file, similarity };
      }
      if (best === null || best.similarity < threshold) continue;
      findings.push(
        findingFromItem(
          "CQ-DOC-002",
          item,
          firstPhrase(item.text),
          `paragraph closely matches ${best.file} (shingle similarity ${best.similarity.toFixed(2)})`,
          phraseIndex(item),
        ),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-DOC-004 — accepted ADR edited in place
// Requires `readFile` declaring an accepted status for an ADR file. Pure status,
// formatting-only (whitespace-normalized equality), and additions consisting solely
// of superseding lines never fire. Abstains without `readFile` or for proposed ADRs.
// ---------------------------------------------------------------------------

const STATUS_LINE = /^\s*(?:\*\*)?status(?:\*\*)?\s*[:-]\s*([A-Za-z]+)/i;
const STATUS_SEARCH = /(?:\*\*)?\s*status\s*(?:\*\*)?\s*[:-]\s*([A-Za-z]+)/i;

function normalizedBodyLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (STATUS_LINE.test(line)) continue;
    const normalized = line.trim().replace(/\s+/g, " ");
    if (normalized !== "") out.push(normalized);
  }
  return out;
}

function multisetDiff(a: readonly string[], b: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const entry of b) counts.set(entry, (counts.get(entry) ?? 0) + 1);
  const out: string[] = [];
  for (const entry of a) {
    const left = counts.get(entry) ?? 0;
    if (left > 0) counts.set(entry, left - 1);
    else out.push(entry);
  }
  return out;
}

export const doc004Detector: Detector = {
  ruleId: "CQ-DOC-004",
  detect(ctx) {
    if (ctx.readFile === undefined) return [];
    const accepted = new Set(
      paramStrings("CQ-DOC-004", "acceptedStatuses").map((s) => s.toLowerCase()),
    );
    const findings: Finding[] = [];
    for (const hunk of ctx.hunks) {
      const oldText = hunk.oldText;
      const newText = hunk.newText ?? hunk.added;
      if (oldText === undefined || newText === undefined) continue;
      const fileText = ctx.readFile(hunk.file);
      if (fileText === null || fileText === "") continue;
      const statusMatch = fileText.match(STATUS_SEARCH);
      if (statusMatch?.[1] === undefined || !accepted.has(statusMatch[1].toLowerCase())) continue;
      const structure = parseMarkdown(hunk.file, fileText, () => true);
      const base = hunk.file.split(/[\\/]/).pop() ?? hunk.file;
      const isAdr =
        structure.genre === "adr" ||
        structure.adr !== undefined ||
        /(?:^|\/)adrs?\//i.test(hunk.file) ||
        /^\d{3,}/.test(base);
      if (!isAdr) continue;

      const oldLines = normalizedBodyLines(oldText);
      const newLines = normalizedBodyLines(newText);
      if (
        oldLines.length === newLines.length &&
        oldLines.every((line, idx) => line === newLines[idx])
      ) {
        continue;
      }
      const added = multisetDiff(newLines, oldLines);
      const removed = multisetDiff(oldLines, newLines);
      if (
        removed.length === 0 &&
        added.length > 0 &&
        added.every((line) => /supersed/i.test(line))
      ) {
        continue;
      }
      if (added.length === 0 && removed.length === 0) continue;
      const changedLine =
        added.find((line) => !/supersed/i.test(line)) ?? removed[0] ?? newLines[0] ?? "ADR body";
      const fileLines = fileText.split("\n");
      let lineNo = fileLines.findIndex((line) => line.trim().replace(/\s+/g, " ") === changedLine);
      if (lineNo < 0) {
        const needle = changedLine.slice(0, 40);
        lineNo = fileLines.findIndex((line) => line.includes(needle));
      }
      if (lineNo < 0) lineNo = 0;
      findings.push(
        finding(
          "CQ-DOC-004",
          "docs",
          hunk.file,
          lineNo + 1,
          changedLine,
          `accepted ADR (status: ${statusMatch[1]}) edited in place`,
        ),
      );
    }
    return findings;
  },
};
