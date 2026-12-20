/**
 * Profile-driven lexical scanner (proposal section 4.2): extracts comments and strings
 * using only a `LanguageProfile` — no parser dependency. Strings and comments are never
 * confused because the scanner is always in exactly one mode: code, a comment, or a
 * string (with recursive code scanning inside template/f-string interpolation).
 *
 * Supported tricky cases: line and block comments (nested where the profile says
 * `nestable`, TypeScript template literals with `${}` interpolation (nested strings and
 * comments inside the expression are extracted), Go backtick and Rust `r#"..."#` raw
 * strings, Python triple-quoted strings and prefix strings (`r`, `f`, `b`, ...), and
 * JavaScript regex-vs-division for the common expression positions.
 *
 * Documented unsupported edges (fail-open by never emitting a guessed lexeme):
 * - A regex literal after `}` is treated as division (block-end vs object-end is
 *   ambiguous lexically); regexes are also not recognized after `)` or identifiers.
 * - C++ raw strings (`R"(...)"`), shell heredocs, and Rust byte-string prefixes beyond
 *   the plain quote are not specially handled; their inner quotes may tokenize plainly.
 * - Python docstring detection is lexical: a triple-quoted string at statement start
 *   whose previous meaningful line opens a block (`:`-terminated) or starts the file.
 *   A bare string statement elsewhere is extracted as a string, not a docstring.
 * - Unterminated strings/comments (common in edit fragments) run to end of input.
 */

import { detectAnchor } from "./anchors.ts";
import type { BlockCommentDef, LanguageProfile, StringDef } from "./languages.ts";
import type {
  CommentForm,
  ExtractedComment,
  ExtractedString,
  LexerResult,
  StringQuoteKind,
} from "./types.ts";

interface ScannerState {
  profile: LanguageProfile;
  text: string;
  i: number;
  comments: ExtractedComment[];
  strings: ExtractedString[];
  lastSignificantChar: string;
  lastWord: string;
}

const REGEX_ALLOWED_AFTER = new Set(" (,=:[!&|?;+-*%<>^~".split(""));
const REGEX_ALLOWED_WORDS = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "yield",
  "await",
]);

function isIdentChar(ch: string): boolean {
  return /[\w$]/.test(ch);
}

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let idx = 0; idx < text.length; idx++) {
    if (text[idx] === "\n") starts.push(idx + 1);
  }
  return starts;
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if ((starts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function stripBlockDecoration(inner: string): string {
  const lines = inner.split("\n").map((line, index) => {
    if (index === 0) return line.replace(/^ /, "");
    const starred = line.replace(/^\s*\*\s?/, "");
    return starred === line ? line.replace(/^\s+/, "") : starred;
  });
  while (lines.length > 0 && (lines[0] ?? "").trim() === "") lines.shift();
  while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") lines.pop();
  return lines
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

class Scanner {
  private readonly starts: number[];
  private readonly sortedStrings: StringDef[];

  constructor(private readonly state: ScannerState) {
    this.starts = lineStartsOf(state.text);
    this.sortedStrings = [...state.profile.strings].sort((a, b) => b.quote.length - a.quote.length);
  }

  private lineAt(offset: number): number {
    return lineOf(this.starts, offset);
  }

  private noteSignificant(ch: string): void {
    this.state.lastSignificantChar = ch;
    this.state.lastWord = "";
  }

  run(): void {
    this.scanCode(false);
    this.finalizeAttachments();
  }

  /** Scan code until EOF, or (when `stopBrace`) until the `}` closing an interpolation. */
  private scanCode(stopBrace: boolean): void {
    const { text, profile } = this.state;
    let braceDepth = 0;
    while (this.state.i < text.length) {
      const i = this.state.i;
      const ch = text[i] ?? "";

      if (stopBrace && ch === "}" && braceDepth === 0) return;
      if (stopBrace && ch === "{") braceDepth++;
      else if (stopBrace && ch === "}") braceDepth--;

      if (this.tryComment()) continue;
      if (profile.family === "python" && this.tryPythonPrefixedString()) continue;
      if (profile.family === "rust" && this.tryRustRawString()) continue;
      if ((profile.family === "rust" || profile.family === "go") && this.tryCharLiteral()) {
        continue;
      }
      const def = this.sortedStrings.find((candidate) => text.startsWith(candidate.quote, i));
      if (def !== undefined) {
        this.parseString(def, {});
        continue;
      }
      if (profile.regexLiteral === true && ch === "/" && this.regexAllowedHere()) {
        this.consumeRegex();
        continue;
      }

      this.state.i++;
      if (!/\s/.test(ch)) {
        if (isIdentChar(ch)) {
          this.state.lastWord += ch;
          this.state.lastSignificantChar = ch;
        } else {
          this.noteSignificant(ch);
        }
      } else if (!isIdentChar(ch)) {
        this.state.lastWord = "";
      }
    }
  }

  private tryComment(): boolean {
    const { text, profile } = this.state;
    const i = this.state.i;

    const docLines = profile.docComments
      .filter((d): d is Extract<typeof d, { form: "line-prefix" }> => d.form === "line-prefix")
      .map((d) => d.prefix)
      .sort((a, b) => b.length - a.length);
    for (const prefix of docLines) {
      if (text.startsWith(prefix, i)) {
        this.parseLineComment(prefix, "doc-line");
        return true;
      }
    }

    const docBlocks = profile.docComments
      .filter((d): d is Extract<typeof d, { form: "block-leading" }> => d.form === "block-leading")
      .map((d) => d.opener)
      .sort((a, b) => b.length - a.length);
    for (const opener of docBlocks) {
      if (text.startsWith(opener, i) && text[i + opener.length] !== "/") {
        const def = profile.blockComments.find((b) => opener.startsWith(b.open));
        if (def !== undefined) {
          this.parseBlockComment(def, opener, "doc-block");
          return true;
        }
      }
    }

    const linePrefixes = [...profile.lineCommentPrefixes].sort((a, b) => b.length - a.length);
    for (const prefix of linePrefixes) {
      if (text.startsWith(prefix, i)) {
        this.parseLineComment(prefix, "line");
        return true;
      }
    }

    for (const def of profile.blockComments) {
      if (text.startsWith(def.open, i)) {
        this.parseBlockComment(def, def.open, "block");
        return true;
      }
    }
    return false;
  }

  private parseLineComment(prefix: string, form: CommentForm): void {
    const { text } = this.state;
    const start = this.state.i;
    this.state.i += prefix.length;
    const bodyStart = this.state.i;
    while (this.state.i < text.length && text[this.state.i] !== "\n") this.state.i++;
    const raw = text.slice(bodyStart, this.state.i).replace(/\r$/, "");
    this.state.comments.push({
      form,
      attachment: "standalone",
      text: raw.startsWith(" ") ? raw.slice(1) : raw,
      delimiter: prefix,
      startLine: this.lineAt(start),
      endLine: this.lineAt(Math.max(start, this.state.i - 1)),
      startOffset: start,
      endOffset: this.state.i,
    });
  }

  private parseBlockComment(def: BlockCommentDef, opener: string, form: CommentForm): void {
    const { text } = this.state;
    const start = this.state.i;
    const innerStart = start + opener.length;
    this.state.i = innerStart;
    let depth = 1;
    let innerEnd = text.length;
    while (this.state.i < text.length) {
      if (def.nestable && text.startsWith(def.open, this.state.i)) {
        depth++;
        this.state.i += def.open.length;
        continue;
      }
      if (text.startsWith(def.close, this.state.i)) {
        depth--;
        if (depth === 0) {
          innerEnd = this.state.i;
          this.state.i += def.close.length;
          break;
        }
        this.state.i += def.close.length;
        continue;
      }
      this.state.i++;
    }
    this.state.comments.push({
      form,
      attachment: "standalone",
      text: stripBlockDecoration(text.slice(innerStart, innerEnd)),
      delimiter: opener,
      startLine: this.lineAt(start),
      endLine: this.lineAt(Math.max(start, this.state.i - 1)),
      startOffset: start,
      endOffset: this.state.i,
    });
  }

  private tryPythonPrefixedString(): boolean {
    const { text } = this.state;
    const i = this.state.i;
    if (i > 0 && isIdentChar(text[i - 1] ?? "")) return false;
    let j = i;
    const flags: string[] = [];
    while (j < text.length && j - i < 2 && "rRbBuUfF".includes(text[j] ?? "")) {
      flags.push((text[j] ?? "").toLowerCase());
      j++;
    }
    const def = this.sortedStrings.find((candidate) => text.startsWith(candidate.quote, j));
    if (def === undefined || flags.length === 0) return false;
    this.state.i = j;
    this.parseString(def, {
      raw: flags.includes("r"),
      fstring: flags.includes("f"),
    });
    return true;
  }

  private tryRustRawString(): boolean {
    const { text } = this.state;
    const i = this.state.i;
    if (i > 0 && isIdentChar(text[i - 1] ?? "")) return false;
    const match = /^(?:br|r)(#+)"/.exec(text.slice(i, i + 32));
    if (match === null) return false;
    if ((text[i] ?? "") !== "r" && text[i + 1] !== "r") return false;
    const hashes = match[1] ?? "";
    const openLength = (text[i] === "b" ? 2 : 1) + hashes.length + 1;
    const start = i;
    const contentStart = i + openLength;
    const close = `"${hashes}`;
    const closeAt = text.indexOf(close, contentStart);
    const contentEnd = closeAt < 0 ? text.length : closeAt;
    this.state.i = closeAt < 0 ? text.length : closeAt + close.length;
    this.pushString({
      text: text.slice(contentStart, contentEnd),
      quoteKind: "raw",
      start,
      end: this.state.i,
      hasInterpolation: false,
      pythonDocstring: false,
    });
    return true;
  }

  /** Rust char literals and Go runes are consumed without emitting a string. */
  private tryCharLiteral(): boolean {
    const { text } = this.state;
    const match = /^'(?:\\.|[^'\\\n])'/.exec(text.slice(this.state.i, this.state.i + 8));
    if (match === null) return false;
    this.state.i += match[0].length;
    this.noteSignificant("'");
    return true;
  }

  private regexAllowedHere(): boolean {
    if (REGEX_ALLOWED_WORDS.has(this.state.lastWord)) return true;
    if (this.state.lastWord !== "") return false;
    return (
      this.state.lastSignificantChar === "" ||
      REGEX_ALLOWED_AFTER.has(this.state.lastSignificantChar)
    );
  }

  private consumeRegex(): void {
    const { text } = this.state;
    this.state.i++; // opening /
    let inClass = false;
    while (this.state.i < text.length) {
      const ch = text[this.state.i] ?? "";
      if (ch === "\\") {
        this.state.i += 2;
        continue;
      }
      if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        this.state.i++;
        break;
      } else if (ch === "\n") break;
      this.state.i++;
    }
    while (this.state.i < text.length && /[a-z]/i.test(text[this.state.i] ?? "")) this.state.i++;
    this.noteSignificant("/");
  }

  private parseString(
    def: StringDef,
    options: { raw?: boolean; fstring?: boolean; quoteKindOverride?: StringQuoteKind },
  ): void {
    const { text, profile } = this.state;
    const start = this.state.i;
    this.state.i += def.quote.length;
    const contentStart = this.state.i;
    const raw = options.raw ?? def.raw;
    const templateInterp = def.interpolation === "${}";
    const fstring = options.fstring === true && def.interpolation === "{}";
    let hasInterpolation = false;
    let closed = false;

    while (this.state.i < text.length) {
      const i = this.state.i;
      const ch = text[i] ?? "";
      if (!raw && ch === "\\") {
        this.state.i += 2;
        continue;
      }
      if (templateInterp && text.startsWith("${", i)) {
        hasInterpolation = true;
        this.state.i += 2;
        this.scanCode(true);
        if (text[this.state.i] === "}") this.state.i++;
        continue;
      }
      if (fstring && ch === "{") {
        if (text[i + 1] === "{") {
          this.state.i += 2;
          continue;
        }
        hasInterpolation = true;
        this.state.i++;
        this.scanCode(true);
        if (text[this.state.i] === "}") this.state.i++;
        continue;
      }
      if (text.startsWith(def.quote, i)) {
        closed = true;
        break;
      }
      if (!def.multiline && ch === "\n") break;
      this.state.i++;
    }

    const contentEnd = this.state.i;
    if (closed) this.state.i += def.quote.length;
    this.pushString({
      text: text.slice(contentStart, contentEnd),
      quoteKind: options.quoteKindOverride ?? def.kind,
      start,
      end: this.state.i,
      hasInterpolation,
      multiline: def.multiline,
      pythonDocstring:
        profile.family === "python" &&
        (def.kind === "triple-single" || def.kind === "triple-double") &&
        this.isPythonDocstringPosition(start),
    });
  }

  private pushString(fields: {
    text: string;
    quoteKind: StringQuoteKind;
    start: number;
    end: number;
    hasInterpolation: boolean;
    multiline?: boolean;
    pythonDocstring: boolean;
  }): void {
    const { text } = this.state;
    this.state.strings.push({
      text: fields.text,
      quoteKind: fields.quoteKind,
      multiline: fields.multiline ?? fields.text.includes("\n"),
      hasInterpolation: fields.hasInterpolation,
      anchor: detectAnchor(text, fields.start),
      isDocstring: fields.pythonDocstring,
      startLine: this.lineAt(fields.start),
      endLine: this.lineAt(Math.max(fields.start, fields.end - 1)),
      startOffset: fields.start,
      endOffset: fields.end,
    });
    this.noteSignificant('"');
  }

  private isPythonDocstringPosition(start: number): boolean {
    const { text } = this.state;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    if (text.slice(lineStart, start).trim() !== "") return false;
    const lines = text.slice(0, lineStart).split("\n");
    for (let idx = lines.length - 1; idx >= 0; idx--) {
      const trimmed = (lines[idx] ?? "").trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      return trimmed.endsWith(":");
    }
    return true;
  }

  private finalizeAttachments(): void {
    const { text, comments } = this.state;
    const inComment = (offset: number): boolean =>
      comments.some((c) => offset >= c.startOffset && offset < c.endOffset);
    const codeBefore = (from: number, to: number): boolean => {
      for (let offset = from; offset < to; offset++) {
        const ch = text[offset] ?? "";
        if (!/\s/.test(ch) && !inComment(offset)) return true;
      }
      return false;
    };
    const lineStartOf = (offset: number): number => text.lastIndexOf("\n", offset - 1) + 1;

    for (const comment of comments) {
      const beforeOnLine = codeBefore(lineStartOf(comment.startOffset), comment.startOffset);
      if (beforeOnLine) {
        comment.attachment = "trailing";
        continue;
      }
      if (!codeBefore(0, comment.startOffset)) {
        comment.attachment = "header";
        continue;
      }
      const nextLineStart =
        text.indexOf("\n", comment.endOffset) < 0 ? -1 : text.indexOf("\n", comment.endOffset) + 1;
      if (nextLineStart >= 0) {
        const lineEnd = text.indexOf("\n", nextLineStart);
        const nextLine = text.slice(nextLineStart, lineEnd < 0 ? text.length : lineEnd);
        const nextOffset = nextLineStart + (nextLine.length - nextLine.trimStart().length);
        if (
          nextLine.trim() !== "" &&
          !comments.some(
            (c) =>
              c.startOffset === nextOffset ||
              (nextOffset >= c.startOffset && nextOffset < c.endOffset),
          )
        ) {
          comment.attachment = "leading";
          continue;
        }
      }
      comment.attachment = "standalone";
    }
  }
}

/** Scan `text` with a language profile into comments and strings (pure, bounded, linear). */
export function scan(profile: LanguageProfile, text: string): LexerResult {
  const state: ScannerState = {
    profile,
    text,
    i: 0,
    comments: [],
    strings: [],
    lastSignificantChar: "",
    lastWord: "",
  };
  new Scanner(state).run();
  state.comments.sort((a, b) => a.startOffset - b.startOffset);
  state.strings.sort((a, b) => a.startOffset - b.startOffset);
  return { comments: state.comments, strings: state.strings };
}
