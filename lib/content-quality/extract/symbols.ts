/**
 * Symbol ownership model (T10): the lexical relation comment -> owner. A `SymbolUnit` is a
 * declaration range found by scanning masked code lines with the language profile (no parser
 * dependency), and each comment span is owned whole by exactly one symbol (attached leading/
 * doc comments, or comments inside the body) or by the file (file-level comments: headers,
 * module docs, and standalone comments between top-level symbols). Range ends come from the
 * profile's `symbolEndStrategy`: brace matching on masked text, Python-style indentation,
 * `end`-keyword nesting, or a conservative declaration-line fallback that never swallows the
 * rest of the file. Pure and synchronous: text arrives as arguments, scanning reuses the
 * profile-driven lexer so comment tokens inside strings never count.
 */

import { type LanguageProfile, profileForPath } from "./languages.ts";
import { scan } from "./lexer.ts";
import type { ExtractedComment, LexerResult } from "./types.ts";

/** A comment span owned by a symbol or by the file; docstring strings carry `isDocstring`. */
export interface CommentSpan extends ExtractedComment {
  isDocstring?: boolean;
}

export interface SymbolUnit {
  name: string;
  kind: string;
  declStartLine: number;
  startLine: number;
  endLine: number;
  attachedComments: CommentSpan[];
  bodyComments: CommentSpan[];
}

export interface SymbolScanResult {
  symbols: SymbolUnit[];
  fileComments: CommentSpan[];
}

/** Leading words that open a statement, never a declaration, for doc attachment. */
const STATEMENT_KEYWORDS = new Set([
  "if",
  "else",
  "return",
  "while",
  "for",
  "foreach",
  "switch",
  "case",
  "catch",
  "throw",
  "try",
  "do",
  "break",
  "continue",
  "yield",
  "await",
  "print",
  "echo",
  "puts",
  "printf",
  "guard",
  "defer",
  "go",
  "with",
]);

const FUNCTION_KEYWORDS = new Set([
  "def",
  "defp",
  "defmacro",
  "defmacrop",
  "defn",
  "fn",
  "func",
  "function",
  "fun",
  "sub",
  "proc",
  "defn-",
]);

const MODIFIER_WORDS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "static",
  "final",
  "abstract",
  "synchronized",
  "override",
  "async",
  "virtual",
  "sealed",
  "open",
  "suspend",
  "extern",
  "explicit",
  "friend",
]);

/** Words that are a return/field type, not the declared name, after a modifier. */
const TYPE_WORDS = new Set([
  "void",
  "int",
  "long",
  "short",
  "byte",
  "boolean",
  "bool",
  "float",
  "double",
  "char",
  "string",
  "str",
  "var",
  "auto",
]);

export interface DeclarationInfo {
  kind: string;
  name: string;
  isExported: boolean;
}

function kindForKeyword(keyword: string): string {
  if (FUNCTION_KEYWORDS.has(keyword)) return "function";
  if (
    keyword === "const" ||
    keyword === "let" ||
    keyword === "var" ||
    keyword === "val" ||
    keyword === "my" ||
    keyword === "our"
  ) {
    return "variable";
  }
  if (keyword === "test") return "test";
  return keyword;
}

/**
 * Detect a declaration on one code line for doc attachment, driven by the profile's
 * declaration-keyword set. Returns null for statements and for languages without
 * declaration keywords (data/config formats), so their comments stay plain comments.
 */
export function detectDeclaration(line: string, profile: LanguageProfile): DeclarationInfo | null {
  let trimmed = line.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith("(")) trimmed = trimmed.slice(1).trimStart();

  const keywords = new Set(profile.declarationKeywords.map((k) => k.toLowerCase()));
  if (keywords.size === 0) return null;

  const words = trimmed.match(/@?[\w][\w-]*/g) ?? [];
  const first = (words[0] ?? "").toLowerCase();
  if (STATEMENT_KEYWORDS.has(first)) return null;

  const isExportedWord = (w: string): boolean => w === "export" || w === "pub" || w === "public";

  // Python: def/class (async def handled by the optional prefix).
  if (profile.id === "python") {
    const fn = trimmed.match(/^(?:async\s+def|def)\s+(\w+)\s*\(/);
    if (fn?.[1] !== undefined) return { kind: "function", name: fn[1], isExported: false };
    const cls = trimmed.match(/^class\s+(\w+)/);
    if (cls?.[1] !== undefined) return { kind: "class", name: cls[1], isExported: false };
    return null;
  }

  // Haskell type signature: `name :: Type`.
  if (profile.id === "haskell") {
    const sig = trimmed.match(/^(\w+)\s*::/);
    if (sig?.[1] !== undefined) return { kind: "function", name: sig[1], isExported: false };
  }

  // R: `name <- function(...)`.
  if (profile.id === "r") {
    const assign = trimmed.match(/^([\w.]+)\s*(?:<-|=)\s*function\s*\(/);
    if (assign?.[1] !== undefined) return { kind: "function", name: assign[1], isExported: false };
  }

  // Go method: `func (recv T) Name(`.
  if (profile.id === "go") {
    const method = trimmed.match(/^func\s*\([^)]*\)\s*(\w+)\s*\(/);
    if (method?.[1] !== undefined) {
      return { kind: "function", name: method[1], isExported: /^[A-Z]/.test(method[1]) };
    }
  }

  // Shell `name() { ... }` without the `function` keyword.
  if (profile.id === "shell") {
    const fn = trimmed.match(/^(\w[\w-]*)\s*\(\)\s*\{?/);
    if (fn?.[1] !== undefined) return { kind: "function", name: fn[1], isExported: false };
  }

  // Method shape: `(modifiers)* Type name(` — covers Java/C#/PHP/Swift/Kotlin/
  // Dart-style declarations and keyword-led functions (`fun f(`, `def f(`).
  const method = trimmed.match(
    /^((?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|async|virtual|sealed|open|suspend|fileprivate)\s+)*)(?:<[^>]*>\s*)?([\w<>[\].]+)\s+(\w+)\s*\(/,
  );
  if (method?.[3] !== undefined) {
    const typeWord = (method[2] ?? "").toLowerCase();
    const nameWord = method[3];
    const modifiers = method[1] ?? "";
    const typeIsKeyword = keywords.has(typeWord) || MODIFIER_WORDS.has(typeWord);
    if (
      !STATEMENT_KEYWORDS.has(typeWord) &&
      !STATEMENT_KEYWORDS.has(nameWord.toLowerCase()) &&
      (modifiers !== "" ||
        typeIsKeyword ||
        TYPE_WORDS.has(typeWord) ||
        /[<[\].]/.test(method[2] ?? ""))
    ) {
      return {
        kind: "function",
        name: nameWord,
        isExported:
          /\bpublic\b/.test(modifiers) || (profile.id === "go" && /^[A-Z]/.test(nameWord)),
      };
    }
  }

  // Field shape: `(modifiers)* Type name (=|;|:)` for typed fields/constants.
  const field = trimmed.match(
    /^((?:(?:public|private|protected|internal|static|final|abstract|const|let|var|val|my|our|open)\s+)*)([\w<>[\].]+)\s+(\w+)\s*(?:=|;|:)/,
  );
  if (field?.[3] !== undefined) {
    const typeWord = (field[2] ?? "").toLowerCase();
    const starterWords = ["const", "let", "var", "val", "my", "our"];
    const javaLike = [
      "java",
      "csharp",
      "cpp",
      "c",
      "objc",
      "php",
      "swift",
      "kotlin",
      "scala",
      "dart",
    ];
    const fieldApplies =
      TYPE_WORDS.has(typeWord) ||
      starterWords.includes(typeWord) ||
      ((field[1] ?? "") !== "" && javaLike.includes(profile.id));
    if (
      fieldApplies &&
      !STATEMENT_KEYWORDS.has(typeWord) &&
      !keywords.has((field[3] ?? "").toLowerCase())
    ) {
      return {
        kind: "variable",
        name: field[3] ?? "",
        isExported: /\bpublic\b/.test(field[1] ?? ""),
      };
    }
  }

  // Keyword-led declaration: name is the first non-keyword word after the last
  // declaration keyword among the leading words (skipping a lone type word).
  let kwIndex = -1;
  let kwWord = "";
  const scanLimit = Math.min(words.length, 6);
  for (let idx = 0; idx < scanLimit; idx++) {
    const w = (words[idx] ?? "").toLowerCase();
    if (keywords.has(w)) {
      kwIndex = idx;
      kwWord = w;
    }
  }
  if (kwIndex < 0) return null;
  let nameIndex = kwIndex + 1;
  const afterKw = (words[nameIndex] ?? "").toLowerCase();
  if (TYPE_WORDS.has(afterKw) && keywords.has(afterKw) === false) nameIndex++;
  // Go `func (r T) Name(`: receiver words sit between `func` and the name.
  if (profile.id === "go" && kwWord === "func" && trimmed.includes("(")) {
    const receiver = trimmed.match(/^func\s*\([^)]*\)\s*(\w+)/);
    if (receiver?.[1] !== undefined) {
      return { kind: "function", name: receiver[1], isExported: /^[A-Z]/.test(receiver[1]) };
    }
  }
  const name = words[nameIndex];
  if (name === undefined || STATEMENT_KEYWORDS.has(name.toLowerCase())) return null;
  if (
    keywords.has(name.toLowerCase()) &&
    !["type", "data", "newtype"].includes(name.toLowerCase())
  ) {
    // `impl` with no following name word, or a bare keyword line: no symbol.
    if (kwWord !== "impl") return null;
    return {
      kind: "impl",
      name: "",
      isExported: words.some((w) => isExportedWord(w.toLowerCase())),
    };
  }
  return {
    kind: kindForKeyword(kwWord),
    name,
    isExported:
      words.slice(0, kwIndex + 1).some((w) => isExportedWord(w.toLowerCase())) ||
      (profile.id === "go" && /^[A-Z]/.test(name)),
  };
}

const CONTINUATION_END = /[,([{:+\-*/%&|=<>.?\\]$/;

function indentOf(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4;
    else break;
  }
  return width;
}

/** Mask comments and strings to spaces (newlines preserved) so braces/keywords in them never count. */
function maskedText(text: string, scanned: LexerResult): string {
  const chars = text.split("");
  const mask = (start: number, end: number): void => {
    for (let idx = start; idx < end && idx < chars.length; idx++) {
      if (chars[idx] !== "\n") chars[idx] = " ";
    }
  };
  for (const comment of scanned.comments) mask(comment.startOffset, comment.endOffset);
  for (const str of scanned.strings) mask(str.startOffset, str.endOffset);
  return chars.join("");
}

/**
 * Bare method/constructor shape not covered by keyword-led detection:
 * `name(args) {` or `name(args): Type {` on its own line (TS/JS/Java method shorthand,
 * Rust `fn` is keyword-led). Statement keywords and calls ending in `;` never qualify.
 */
function detectBareMethod(line: string): DeclarationInfo | null {
  const trimmed = line.trim();
  const match =
    /^(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|async|virtual|sealed|open|suspend|fileprivate|get|set)\s+)*(\w+)\s*\([^)]*\)\s*(?::\s*[\w<>\[\].]+\s*)?\{/.exec(
      trimmed,
    );
  if (match?.[1] === undefined) return null;
  const name = match[1];
  if (STATEMENT_KEYWORDS.has(name.toLowerCase())) return null;
  return { kind: "function", name, isExported: false };
}

/** Generic brace-block header for profiles without declaration keywords (CSS, HCL, ...). */
function detectBraceBlock(line: string): DeclarationInfo | null {
  const trimmed = line.trim();
  const match = /^([A-Za-z_][\w-]*|\.[\w-]+|#[\w-]+)\b[^\n;]*\{\s*$/.exec(trimmed);
  if (match?.[1] === undefined) return null;
  if (STATEMENT_KEYWORDS.has(match[1].toLowerCase())) return null;
  return { kind: "block", name: match[1], isExported: false };
}

function detectSymbolLine(line: string, profile: LanguageProfile): DeclarationInfo | null {
  const declared = detectDeclaration(line, profile);
  if (declared !== null) return declared;
  if (profile.declarationKeywords.length === 0) return detectBraceBlock(line);
  // Bare methods only make sense in brace/indent languages with callable declarations.
  const strategy = profile.symbolEndStrategy ?? "line";
  if (strategy === "braces" || strategy === "indent") return detectBareMethod(line);
  return null;
}

/** Conservative end: declaration lines until a blank line or a line dedented to <= the declaration. */
function fallbackEndLine(lines: readonly string[], declLine: number): number {
  const declIndent = indentOf(lines[declLine - 1] ?? "");
  let end = declLine;
  for (let line = declLine + 1; line <= lines.length; line++) {
    const raw = lines[line - 1] ?? "";
    if (raw.trim() === "") break;
    const prev = lines[end - 1] ?? "";
    const continues =
      CONTINUATION_END.test(prev.trim()) ||
      indentOf(raw) > declIndent ||
      /^\)/.test(raw.trim()) ||
      /^\]/.test(raw.trim());
    if (!continues) break;
    if (indentOf(raw) < declIndent) break;
    end = line;
  }
  return end;
}

function bracesEndLine(
  masked: string,
  lineStarts: number[],
  declLine: number,
  lines: readonly string[],
): number {
  const startOffset = lineStarts[declLine - 1] ?? 0;
  const openAt = masked.indexOf("{", startOffset);
  if (openAt < 0) return fallbackEndLine(lines, declLine);
  // A `{` after a statement terminator or a few lines below belongs to a later
  // declaration, not this one (e.g. `const done = true;` before a function): fall back.
  const between = masked.slice(startOffset, openAt);
  if (between.includes(";") || between.includes("}")) return fallbackEndLine(lines, declLine);
  if (lineOfOffset(lineStarts, openAt) - declLine > 5) return fallbackEndLine(lines, declLine);
  let depth = 0;
  for (let idx = openAt; idx < masked.length; idx++) {
    const ch = masked[idx] ?? "";
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return lineOfOffset(lineStarts, idx);
      }
    }
  }
  return lines.length;
}

function lineOfOffset(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if ((starts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function indentEndLine(lines: readonly string[], declLine: number): number {
  const declIndent = indentOf(lines[declLine - 1] ?? "");
  let end = declLine;
  for (let line = declLine + 1; line <= lines.length; line++) {
    const raw = lines[line - 1] ?? "";
    if (raw.trim() === "") continue;
    if (indentOf(raw) <= declIndent) break;
    end = line;
  }
  return end;
}

const END_OPENERS: Record<string, ReadonlySet<string>> = {
  ruby: new Set([
    "def",
    "class",
    "module",
    "if",
    "unless",
    "case",
    "begin",
    "do",
    "for",
    "while",
    "until",
  ]),
  lua: new Set(["function", "if", "for", "while", "do"]),
  elixir: new Set(["fn", "do"]),
  julia: new Set(["function", "struct", "macro", "module", "if", "for", "while", "begin", "let"]),
};

function endKeywordEndLine(
  profile: LanguageProfile,
  codeLines: readonly string[],
  declLine: number,
): number {
  const openers = END_OPENERS[profile.id];
  if (openers === undefined) return fallbackEndLine(codeLines, declLine);
  let depth = 0;
  let sawOpener = false;
  for (let line = declLine; line <= codeLines.length; line++) {
    const words = (codeLines[line - 1] ?? "").match(/[A-Za-z_][\w]*/g) ?? [];
    for (const word of words) {
      const lower = word.toLowerCase();
      if (lower === "end") {
        if (depth > 0) depth--;
        if (sawOpener && depth === 0) return line;
        continue;
      }
      if (openers.has(lower)) {
        if (profile.id === "elixir" && lower === "do") {
          // `do:` keyword form opens no block (no matching `end`).
          const src = codeLines[line - 1] ?? "";
          const at = src.indexOf(word);
          if (src[at + word.length] === ":") continue;
        }
        depth++;
        sawOpener = true;
      }
    }
  }
  return fallbackEndLine(codeLines, declLine);
}

function endLineFor(
  strategy: string,
  profile: LanguageProfile,
  masked: string,
  lineStarts: readonly number[],
  codeLines: readonly string[],
  declLine: number,
): number {
  if (strategy === "braces") return bracesEndLine(masked, [...lineStarts], declLine, codeLines);
  if (strategy === "indent") return indentEndLine(codeLines, declLine);
  if (strategy === "end-keyword") return endKeywordEndLine(profile, codeLines, declLine);
  return fallbackEndLine(codeLines, declLine);
}

function isDecoratorLine(code: string): boolean {
  const trimmed = code.trim();
  return trimmed.startsWith("@") || trimmed.startsWith("#[");
}

/**
 * Build the symbol index from an already-scanned text. Shared by `scanSymbols` and the
 * classifier (which already holds a lexer result for its text).
 */
export function buildSymbolIndex(
  profile: LanguageProfile,
  text: string,
  scanned: LexerResult,
): SymbolScanResult {
  const lines = text.split("\n");
  const masked = maskedText(text, scanned);
  const codeLines = masked.split("\n");
  const lineStarts: number[] = [0];
  for (let idx = 0; idx < text.length; idx++) {
    if (text[idx] === "\n") lineStarts.push(idx + 1);
  }
  const strategy = profile.symbolEndStrategy ?? "line";

  const symbols: SymbolUnit[] = [];
  for (let line = 1; line <= codeLines.length; line++) {
    const info = detectSymbolLine(codeLines[line - 1] ?? "", profile);
    if (info === null) continue;
    const name = info.name === "" ? info.kind : info.name;
    const endLine = endLineFor(strategy, profile, masked, lineStarts, codeLines, line);
    symbols.push({
      name,
      kind: info.kind,
      declStartLine: line,
      startLine: line,
      endLine: Math.max(line, endLine),
      attachedComments: [],
      bodyComments: [],
    });
  }
  symbols.sort((a, b) => a.declStartLine - b.declStartLine || b.endLine - a.endLine);

  const commentLines = new Set<number>();
  const spans: CommentSpan[] = [];
  for (const comment of scanned.comments) {
    spans.push(comment);
    for (let line = comment.startLine; line <= comment.endLine; line++) commentLines.add(line);
  }
  for (const str of scanned.strings) {
    if (str.isDocstring !== true) continue;
    spans.push({
      form: "doc-block",
      attachment: "leading",
      text: str.text,
      startLine: str.startLine,
      endLine: str.endLine,
      startOffset: str.startOffset,
      endOffset: str.endOffset,
      isDocstring: true,
    });
  }
  spans.sort((a, b) => a.startLine - b.startLine || a.startOffset - b.startOffset);

  const fileComments: CommentSpan[] = [];
  const innerPrefixes = new Set(profile.innerDocLinePrefixes ?? []);

  for (const span of spans) {
    // Inner/module docs (Rust `//!`, `/*!`) document the file by themselves.
    if (span.delimiter !== undefined && innerPrefixes.has(span.delimiter)) {
      fileComments.push(span);
      continue;
    }
    // Attached: the next declaration below the span, with only decorator or comment
    // lines in between and no blank line (a blank line breaks attachment).
    let attached: SymbolUnit | null = null;
    for (const symbol of symbols) {
      if (symbol.declStartLine <= span.endLine) continue;
      let blocked = false;
      for (let line = span.endLine + 1; line < symbol.declStartLine; line++) {
        const raw = lines[line - 1] ?? "";
        if (raw.trim() === "") {
          blocked = true;
          break;
        }
        if (commentLines.has(line)) continue;
        if (isDecoratorLine(codeLines[line - 1] ?? "")) continue;
        blocked = true;
        break;
      }
      if (!blocked) attached = symbol;
      break;
    }
    if (attached !== null) {
      attached.attachedComments.push(span);
      continue;
    }
    // Body: innermost symbol whose [declStartLine, endLine] contains the span start.
    let owner: SymbolUnit | null = null;
    for (const symbol of symbols) {
      if (span.startLine < symbol.startLine || span.startLine > symbol.endLine) continue;
      if (
        owner === null ||
        symbol.endLine - symbol.startLine < owner.endLine - owner.startLine ||
        (symbol.endLine - symbol.startLine === owner.endLine - owner.startLine &&
          symbol.declStartLine > owner.declStartLine)
      ) {
        owner = symbol;
      }
    }
    if (owner !== null) {
      owner.bodyComments.push(span);
      continue;
    }
    fileComments.push(span);
  }

  return { symbols, fileComments };
}

/** Scan `text` of `file` into symbols with owned comments plus file-level comments. */
export function scanSymbols(file: string, text: string): SymbolScanResult {
  const profile = profileForPath(file);
  if (profile === null) return { symbols: [], fileComments: [] };
  return buildSymbolIndex(profile, text, scan(profile, text));
}
