/**
 * Relational / consistency detectors (proposal section 5, relational + consistency
 * strategies): checks that relate an item to adjacent code, to sibling items, to the
 * file's other docstrings, to edit hunks, or to other documents. Every threshold and
 * vocabulary list lives in the catalog `detector.params`; a detector abstains whenever
 * the context it needs (`adjacentCode`, `readFile`, sibling docstrings)
 * is absent or the pattern is ambiguous. Pure and synchronous: no I/O, no Pi imports.
 */

import { LANGUAGE_PROFILES, profileForPath } from "../extract/languages.ts";
import { scan } from "../extract/lexer.ts";
import { scanSymbols } from "../extract/symbols.ts";
import type { ContentItem } from "../extract/types.ts";
import { isDirectiveComment } from "../classify/exclusions.ts";
import { DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES, RULES_BY_ID } from "../policy/catalog.ts";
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
  // Directive items (subtype `directive`) are machine-handled text: only CQ-COM-011
  // reads them, every other relational detector ignores them here.
  return ctx.items.filter(
    (item) => surfaces.includes(item.surface) && item.subtype !== "directive",
  );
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
// Signature parsing for CQ-DST-003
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
// Two token-overlap artifacts are excluded before comparing: tokens that appear
// only inside sibling comments within the adjacent-code window (the window is
// raw file text, so a neighbouring field's doc comment must not count as code),
// and split line items — consecutive line comments forming one block share their
// markers, so a `because` on the previous line still suppresses the block.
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
    // Consecutive non-trailing line comments in one file form one block: a
    // rationale marker on any line of the block covers the whole block.
    const blockTextByItem = new Map<ContentItem, string>();
    const byFile = new Map<string, ContentItem[]>();
    for (const item of itemsOn(ctx, ["comment"])) {
      const group = byFile.get(item.location.file) ?? [];
      group.push(item);
      byFile.set(item.location.file, group);
    }
    for (const group of byFile.values()) {
      group.sort((a, b) => a.location.startLine - b.location.startLine);
      let block: ContentItem[] = [];
      const flush = (): void => {
        const text = block.map((entry) => entry.text).join("\n");
        for (const entry of block) blockTextByItem.set(entry, text);
      };
      for (const item of group) {
        const prev = block.at(-1);
        const contiguous =
          prev !== undefined &&
          item.subtype !== "trailing" &&
          prev.subtype !== "trailing" &&
          item.location.startLine === prev.location.endLine + 1;
        if (!contiguous) {
          flush();
          block = [];
        }
        block.push(item);
      }
      flush();
    }
    for (const item of itemsOn(ctx, ["comment"])) {
      const adjacent = item.context.adjacentCode ?? "";
      if (adjacent.trim() === "") continue;
      const blockText = blockTextByItem.get(item) ?? item.text;
      if (markerPatterns.some((pattern) => pattern.test(blockText))) continue;
      const content = contentTokens(item.text, stop, keywords);
      if (content.length < minTokens) continue;
      const codeText = maskCommentsAndDocstrings(adjacent, item.location.file);
      const codeSet = new Set(contentTokens(codeText, stop, keywords));
      const shared = content.filter((token) => codeSet.has(token));
      if (shared.length / content.length < coverage) continue;
      findings.push(
        findingFromItem(
          "CQ-COM-004",
          item,
          firstPhrase(item.text),
          `shares ${shared.map((token) => `"${token}"`).join(", ")} with the adjacent code`,
          phraseIndex(item),
        ),
      );
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-COM-006 — comment names a symbol outside its scope, or a fragile path
// Boundary: the symbol check abstains unless a repo-wide text view exists
// (`ctx.fileTexts`, present in the audit); a candidate counts as in-scope when it
// appears in any other file of that view, or in its own file outside the comment's
// own lines, or is (part of) the enclosing symbol's name. Backticked / camelCase /
// snake_case shapes only; common English words from the catalog are never
// candidates. Three external-name shapes abstain, in any family: a member of a
// dotted chain (`tui.editor.cursorWordRight`, the version placeholder in
// `vX.Y.Z`) belongs to another object's API surface the repo view cannot
// adjudicate; an all-caps constant/env name (`GENTLE_PI_COMMANDS_KEY`) is
// conventionally defined by the host environment, not this repo; and a plain
// lowercase word in backticks (`sky`, `gz`) is vocabulary/example data, not a
// symbol-shaped reference. The path check is independent and language-agnostic:
// a bare filename that matches any file in the repo-wide view is in scope
// wherever it lives (a skill document beside its skill, not only at the
// root). A mention
// qualifies as a path only when it starts with `./`/`../`, or its last segment
// carries a file extension, or its first segment exists as a directory
// (`ctx.fileExists(firstSegment)`); a bare `name.ext` qualifies only when the
// extension is a known file extension (the doc/config extensions below unioned
// with every extension in the language profiles, except interpreter names such
// as `bash`/`zsh`, which must not turn the dotted tool name `tools.bash` into a
// path). Dotted config/API keys and
// slash-separated prose never qualify. A qualified path is flagged only when it
// exists neither as given (repo-root-relative) nor resolved relative to the
// comment file's directory. Absolute, URL and template patterns are skipped, and
// a throwing `fileExists` abstains for that path.
// ---------------------------------------------------------------------------

const PATH_CANDIDATE =
  /(?<![\w.:\\/-])((?:\.{1,2}\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|\.{1,2}\/[A-Za-z0-9_.\-/]+|[A-Za-z_][A-Za-z0-9_-]*\.[A-Za-z0-9]{1,10})/g;

/** Interpreter names that are language-profile extensions but not file extensions for a bare dotted name. */
const NON_FILE_EXTENSIONS: ReadonlySet<string> = new Set(["bash", "zsh"]);

/** Known file extensions: doc/config kinds plus every extension the language profiles know. */
const KNOWN_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "md",
  "txt",
  "lock",
  "snap",
  "cfg",
  "ini",
  "html",
  "css",
  "sql",
  "json",
  "yaml",
  "yml",
  "toml",
  ...LANGUAGE_PROFILES.flatMap((entry) =>
    [...entry.extensions].filter((ext) => !NON_FILE_EXTENSIONS.has(ext.toLowerCase())),
  ),
]);

function normalizePosixPath(path: string): string {
  const parts: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else parts.push("..");
      continue;
    }
    parts.push(segment);
  }
  return parts.join("/");
}

function resolveCommentPath(commentFile: string, mentioned: string): string {
  const slash = commentFile.lastIndexOf("/");
  const dir = slash >= 0 ? commentFile.slice(0, slash) : "";
  return normalizePosixPath(dir === "" ? mentioned : `${dir}/${mentioned}`);
}

interface PathHit {
  path: string;
  index: number;
  end: number;
}

/** Qualify a path-shaped regex hit, or null for prose/absolute/URL/template shapes. */
function qualifyPathHit(
  raw: string,
  text: string,
  index: number,
  fileExists: DetectContext["fileExists"] | undefined,
): string | null {
  const trimmed = raw.replace(/[.,;:]+$/, "");
  if (trimmed === "" || trimmed.startsWith("/") || trimmed.includes("://")) return null;
  if (/[{}<>[\]$*]/.test(trimmed)) return null;
  if (index > 0 && text[index - 1] === "/") return null;
  const lastSegment = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  if (lastSegment === "" || lastSegment === "." || lastSegment === "..") return null;
  if (trimmed.startsWith("./") || trimmed.startsWith("../")) return trimmed;
  if (trimmed.includes("/")) {
    if (/\.[A-Za-z0-9]{1,10}$/.test(lastSegment)) return trimmed;
    const firstSegment = trimmed.split("/")[0] ?? "";
    if (firstSegment !== "" && typeof fileExists === "function") {
      try {
        if (fileExists(firstSegment)) return trimmed;
      } catch {
        // A throwing probe never qualifies a mention as a path by itself.
      }
    }
    return null;
  }
  const filename = /^([A-Za-z_][A-Za-z0-9_-]*)\.([A-Za-z0-9]{1,10})$/.exec(trimmed);
  if (filename !== null) {
    const base = filename[1] ?? "";
    const extension = (filename[2] ?? "").toLowerCase();
    if (base.length >= 2 && KNOWN_FILE_EXTENSIONS.has(extension)) return trimmed;
  }
  return null;
}

export const com006Detector: Detector = {
  ruleId: "CQ-COM-006",
  detect(ctx) {
    const common = new Set(paramStrings("CQ-COM-006", "commonWords").map((w) => w.toLowerCase()));
    const findings: ReturnType<typeof findingFromItem>[] = [];
    const fileTexts = ctx.fileTexts ?? {};
    const bareFileNames = new Set(
      Object.keys(fileTexts).map((path) => path.split("/").at(-1) ?? path),
    );
    for (const item of itemsOn(ctx, ["comment"])) {
      // Fragile path references first (independent of readFile).
      const pathHits: PathHit[] = [];
      for (const match of item.text.matchAll(PATH_CANDIDATE)) {
        const raw = match[0];
        const index = match.index ?? 0;
        const path = qualifyPathHit(raw, item.text, index, ctx.fileExists);
        if (path !== null) pathHits.push({ path, index, end: index + path.length });
      }
      if (typeof ctx.fileExists === "function") {
        const seenPaths = new Set<string>();
        for (const hit of pathHits) {
          if (seenPaths.has(`${hit.index}:${hit.path}`)) continue;
          seenPaths.add(`${hit.index}:${hit.path}`);
          // A bare filename owned by any file in the repo-wide view is in scope
          // wherever that file lives, not only at the root or beside the comment.
          if (!hit.path.includes("/") && bareFileNames.has(hit.path)) continue;
          // Flagged only when the mention exists neither as given
          // (repo-root-relative) nor relative to the comment file's directory.
          let exists = false;
          let abstain = false;
          try {
            exists = ctx.fileExists(hit.path);
          } catch {
            abstain = true;
          }
          if (!abstain && !exists) {
            try {
              exists = ctx.fileExists(resolveCommentPath(item.location.file, hit.path));
            } catch {
              abstain = true;
            }
          }
          if (abstain || exists) continue;
          findings.push(
            findingFromItem(
              "CQ-COM-006",
              item,
              hit.path,
              `path "${hit.path}" not found`,
              hit.index,
            ),
          );
        }
      }

      // Non-local symbol references (abstains without a repo-wide text view:
      // `ctx.fileTexts` absent or carrying no text never runs the symbol check).
      const hasRepoTextView = Object.values(fileTexts).some(
        (entry) => typeof entry === "string" && entry !== "",
      );
      if (!hasRepoTextView) continue;
      const ownText =
        fileTexts[item.location.file] ??
        (typeof ctx.readFile === "function" ? (ctx.readFile(item.location.file) ?? "") : "");
      const outside =
        ownText === ""
          ? ""
          : ownText
              .split("\n")
              .filter(
                (_, idx) => idx + 1 < item.location.startLine || idx + 1 > item.location.endLine,
              )
              .join("\n");
      const enclosing = item.context.enclosingSymbol ?? "";
      const enclosingParts = new Set(splitIdentifier(enclosing).map(stem));

      const candidates: { name: string; index: number }[] = [];
      const seen = new Set<string>();
      const collect = (name: string, index: number): void => {
        if (seen.has(name)) return;
        // A token inside a qualified path is the path finding's business, not a symbol's.
        if (pathHits.some((hit) => index >= hit.index && index < hit.end)) return;
        // A member of a dotted chain (`obj.name`, the `vX` in `vX.Y.Z`) names
        // another object's surface; the repo view cannot adjudicate it.
        const before = index > 0 ? (item.text[index - 1] ?? "") : "";
        const afterAt = index + name.length;
        const after = item.text[afterAt] ?? "";
        const afterNext = item.text[afterAt + 1] ?? "";
        if (before === ".") return;
        if (after === "." && /[A-Za-z_$]/.test(afterNext)) return;
        seen.add(name);
        candidates.push({ name, index });
      };
      for (const match of item.text.matchAll(/`([^`\n]+)`/g)) {
        const name = (match[1] ?? "").trim();
        // A plain lowercase word in backticks is vocabulary/example data
        // (`sky`, `gz`); a backticked reference must be symbol-shaped.
        if (/^[A-Za-z_$][\w$]*$/.test(name) && !/^[a-z]+$/.test(name)) {
          collect(name, (match.index ?? 0) + 1);
        }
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
        // All-caps constant/env names are defined by the host environment by
        // convention (`GENTLE_PI_COMMANDS_KEY`); abstain rather than chase them.
        if (/^[A-Z][A-Z0-9_$]*$/.test(name)) continue;
        if (name === enclosing) continue;
        const nameParts = splitIdentifier(name).map(stem);
        if (nameParts.length > 0 && nameParts.every((part) => enclosingParts.has(part))) continue;
        const elsewhere = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);
        if (elsewhere.test(outside)) continue;
        const inOtherFile = Object.entries(fileTexts).some(
          ([path, entryText]) => path !== item.location.file && elsewhere.test(entryText),
        );
        if (inOtherFile) continue;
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
  if (profile === null) {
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
    // Directive text is never a docstring (CQ-COM-011 owns subtype `directive` items).
    if (isDirectiveComment(comment.text, DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES)) continue;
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
  if (profile === null) return text;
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
            parts.join("; "),
          ),
        );
      }
    }
    // Symbol-aware pass: the hunk edits code identifiers inside a symbol whose
    // attached docstring (from the post-edit file) lies outside the hunk and mentions
    // none of the changed names. Post-edit text arrives via `fileTexts` (selection) or
    // `readFile`; without a locatable fragment this pass abstains and the hunk-based
    // pass above remains the only behavior.
    for (const hunk of ctx.hunks) {
      const oldText = hunk.oldText;
      const newText = hunk.newText ?? hunk.added;
      if (
        oldText === undefined ||
        newText === undefined ||
        oldText === newText ||
        newText.trim() === ""
      ) {
        continue;
      }
      let postText: string | null | undefined = ctx.fileTexts?.[hunk.file];
      if (postText === undefined && ctx.readFile !== undefined) {
        try {
          postText = ctx.readFile(hunk.file);
        } catch {
          postText = null;
        }
      }
      if (postText === null || postText === undefined || postText === "") continue;
      const offset = postText.indexOf(newText);
      if (offset < 0) continue;
      const hunkStartLine = postText.slice(0, offset).split("\n").length;
      const newlines = (newText.match(/\n/g) ?? []).length;
      const hunkEndLine = newText.endsWith("\n")
        ? hunkStartLine + Math.max(0, newlines - 1)
        : hunkStartLine + newlines;
      const oldIds = codeIdentifiers(maskCommentsAndDocstrings(oldText, hunk.file), keywords);
      const newIds = codeIdentifiers(maskCommentsAndDocstrings(newText, hunk.file), keywords);
      const oldSet = new Set(oldIds);
      const newSet = new Set(newIds);
      const added = newIds.filter((name) => !oldSet.has(name));
      const removed = oldIds.filter((name) => !newSet.has(name));
      if (added.length === 0 && removed.length === 0) continue;
      const profile = profileForPath(hunk.file);
      if (profile === null) continue;
      const isDocSpan = (span: { form: string; isDocstring?: boolean }): boolean =>
        span.isDocstring === true ||
        span.form === "doc-block" ||
        span.form === "doc-line" ||
        (profile.attachedLineCommentsAreDoc === true && span.form === "line");
      const index = scanSymbols(hunk.file, postText);
      for (const symbol of index.symbols) {
        if (symbol.startLine > hunkEndLine || hunkStartLine > symbol.endLine) continue;
        const candidates = [
          ...symbol.attachedComments.filter(isDocSpan),
          ...symbol.bodyComments.filter((span) => span.isDocstring === true),
        ].sort((a, b) => a.startLine - b.startLine);
        // Group consecutive doc lines into one docstring unit, as the classifier does.
        const units: { text: string; startLine: number; endLine: number }[] = [];
        for (const span of candidates) {
          const prev = units[units.length - 1];
          if (prev !== undefined && span.startLine === prev.endLine + 1) {
            prev.text = `${prev.text}\n${span.text}`;
            prev.endLine = span.endLine;
            continue;
          }
          units.push({ text: span.text, startLine: span.startLine, endLine: span.endLine });
        }
        for (const unit of units) {
          // A docstring the hunk touched is the existing hunk-based pass's concern.
          if (unit.startLine <= hunkEndLine && hunkStartLine <= unit.endLine) continue;
          const changed = [...added, ...removed];
          if (changed.some((name) => mentionsIdentifier(unit.text, name))) continue;
          const parts: string[] = [];
          if (added.length > 0) parts.push(`added: ${added.map((n) => `"${n}"`).join(", ")}`);
          if (removed.length > 0) parts.push(`removed: ${removed.map((n) => `"${n}"`).join(", ")}`);
          findings.push(
            finding(
              "CQ-DST-001",
              "docstring",
              hunk.file,
              unit.startLine,
              firstPhrase(unit.text),
              parts.join("; "),
            ),
          );
        }
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-COM-008 — symbol-owned comment unchanged beside changed code (info)
// Drives from hunks with oldText/newText and the post-edit text (`fileTexts`, or
// `readFile` fallback as in CQ-DST-001). Fires when the hunk changes non-comment
// code inside a symbol while a comment owned by that symbol (attached or body,
// multi-line spans grouped whole) is byte-identical before/after — or does not
// intersect the hunk at all — and did not move. Comment-only and whitespace-only
// hunks never fire; a comment the hunk also changed never fires. A location
// already flagged by CQ-DST-001 in the same run is skipped (never double-report).
// Abstains when post-edit text or the symbol index is unavailable.
// ---------------------------------------------------------------------------

interface OwnedCommentUnit {
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
  text: string;
  form: string;
  isDocstring?: boolean;
  raws: string[];
}

export const com008Detector: Detector = {
  ruleId: "CQ-COM-008",
  detect(ctx) {
    const dst001Findings = dst001Detector.detect(ctx);
    const findings: Finding[] = [];
    const seen = new Set<string>();
    for (const hunk of ctx.hunks) {
      const oldText = hunk.oldText;
      const newTextFragment = hunk.newText ?? hunk.added;
      if (oldText === undefined || newTextFragment === undefined || oldText === newTextFragment) {
        continue;
      }
      const profile = profileForPath(hunk.file);
      if (profile === null) continue;
      const codeOf = (source: string): string =>
        maskCommentsAndDocstrings(source, hunk.file).replace(/\s+/g, " ").trim();
      if (codeOf(oldText) === codeOf(newTextFragment)) continue;

      let postText: string | null | undefined = ctx.fileTexts?.[hunk.file];
      if (postText === undefined && ctx.readFile !== undefined) {
        try {
          postText = ctx.readFile(hunk.file);
        } catch {
          postText = null;
        }
      }
      if (postText === null || postText === undefined || postText === "") continue;
      const offset = postText.indexOf(newTextFragment);
      if (offset < 0) continue;
      const hunkStartLine = postText.slice(0, offset).split("\n").length;
      const newLines = (newTextFragment.match(/\n/g) ?? []).length;
      const oldLines = (oldText.match(/\n/g) ?? []).length;
      const hunkEndLine = newTextFragment.endsWith("\n")
        ? hunkStartLine + Math.max(0, newLines - 1)
        : hunkStartLine + newLines;

      const index = scanSymbols(hunk.file, postText);
      if (index.symbols.length === 0) continue;
      const oldRaws = new Set<string>();
      for (const comment of scan(profile, oldText).comments) {
        oldRaws.add(oldText.slice(comment.startOffset, comment.endOffset));
      }

      for (const symbol of index.symbols) {
        if (symbol.startLine > hunkEndLine || hunkStartLine > symbol.endLine) continue;
        const spans = [...symbol.attachedComments, ...symbol.bodyComments].sort(
          (a, b) => a.startLine - b.startLine || a.startOffset - b.startOffset,
        );
        const units: OwnedCommentUnit[] = [];
        for (const span of spans) {
          const raw = postText.slice(span.startOffset, span.endOffset);
          const prev = units[units.length - 1];
          if (
            prev !== undefined &&
            span.startLine === prev.endLine + 1 &&
            (span.form === "line" || span.form === "doc-line") &&
            span.form === prev.form
          ) {
            prev.text = `${prev.text}\n${span.text}`;
            prev.endLine = span.endLine;
            prev.endOffset = span.endOffset;
            prev.raws.push(raw);
            continue;
          }
          units.push({
            startLine: span.startLine,
            endLine: span.endLine,
            startOffset: span.startOffset,
            endOffset: span.endOffset,
            text: span.text,
            form: span.form,
            ...(span.isDocstring !== undefined ? { isDocstring: span.isDocstring } : {}),
            raws: [raw],
          });
        }
        for (const unit of units) {
          if (unit.isDocstring === true || unit.form === "doc-block" || unit.form === "doc-line") {
            continue;
          }
          if (isDirectiveComment(unit.text, DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES)) continue;
          const intersects = unit.startLine <= hunkEndLine && hunkStartLine <= unit.endLine;
          if (intersects) {
            if (!unit.raws.every((raw) => oldRaws.has(raw))) continue;
            const firstRaw = unit.raws[0] ?? "";
            const oldAt = firstRaw === "" ? -1 : oldText.indexOf(firstRaw);
            const newAt = firstRaw === "" ? -1 : newTextFragment.indexOf(firstRaw);
            if (oldAt >= 0 && newAt >= 0) {
              const oldLine = oldText.slice(0, oldAt).split("\n").length;
              const newLine = newTextFragment.slice(0, newAt).split("\n").length;
              if (oldLine !== newLine) continue;
            }
          } else if (unit.startLine > hunkEndLine && newLines !== oldLines) {
            continue;
          }
          const alreadyFlagged = dst001Findings.some(
            (flagged) =>
              flagged.file === hunk.file &&
              flagged.startLine <= unit.endLine &&
              unit.startLine <= flagged.endLine,
          );
          if (alreadyFlagged) continue;
          const key = `${hunk.file}:${unit.startLine}:${symbol.name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push(
            finding(
              "CQ-COM-008",
              "comment",
              hunk.file,
              unit.startLine,
              firstPhrase(unit.text),
              `symbol "${symbol.name}" (L${unit.startLine})`,
            ),
          );
        }
      }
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
