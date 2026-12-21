/**
 * Profile-driven lexical scanner (proposal section 4.2): extracts comments and strings
 * using only a `LanguageProfile` — no parser dependency. Strings and comments are never
 * confused because the scanner is always in exactly one mode: code, a comment, or a
 * string (with recursive code scanning inside template/f-string interpolation).
 *
 * Supported tricky cases: line and block comments (nested where the profile says
 * `nestable`, TypeScript template literals with `${}` interpolation (nested strings and
 * comments inside the expression are extracted), Go backtick and Rust `r"..."` /
 * `r#"..."#` raw strings, Python triple-quoted strings and prefix strings (`r`, `f`,
 * `b`, ...), C++ raw strings (`R"delim(...)delim"`), shell/PHP/Perl/Ruby heredoc bodies
 * (masked until their closing tag, fail-open when the tag line is absent), and
 * JavaScript regex-vs-division for the common expression positions.
 *
 * Documented unsupported edges (fail-open by never emitting a guessed lexeme):
 * - A regex literal after `}` is treated as division (block-end vs object-end is
 *   ambiguous lexically); regexes are also not recognized after `)` or identifiers.
 * - Rust byte-string prefixes beyond the plain quote (`b"..."`, `br"..."` are only
 *   special-cased for raw `br"..."`/`r"..."` forms) may tokenize plainly.
 * - Delimited literals (Ruby `%q{}`, Perl `q()`, Elixir sigils, Zig line strings) are
 *   not specially handled; their inner quotes may tokenize plainly, so comment tokens
 *   there can mislead. Interpolation forms other than `${}`, Python f-string `{}`, C# `{}`
 *   and `#{}` (Ruby/Elixir) are masked as plain string text without recursion.
 * - PHP files are only scanned inside `<?php` / `<?=` regions: inline HTML between
 *   tags is skipped wholesale, so HTML comments there are never extracted, and a
 *   `?>` inside a PHP string would end the region early (accepted boundary).
 * - Docstring detection is lexical: Python triple-quoted strings at statement start
 *   (previous meaningful line `:`-terminated or start of file), Julia bare
 *   triple-quoted strings, and Elixir strings after `@doc`/`@moduledoc`/`@typedoc`.
 *   A bare string statement elsewhere is extracted as a string, not a docstring.
 * - Unterminated strings/comments (common in edit fragments) run to end of input.
 */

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
  /** PHP only: whether the scanner is inside a `<?php` region. */
  inPhp: boolean;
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

      if (profile.phpContext === true) {
        if (!this.state.inPhp) {
          if (text.startsWith("<?php", i)) {
            this.state.i += 5;
            this.state.inPhp = true;
            this.noteSignificant("?");
            continue;
          }
          if (text.startsWith("<?=", i)) {
            this.state.i += 3;
            this.state.inPhp = true;
            this.noteSignificant("?");
            continue;
          }
          this.state.i++;
          continue;
        }
        if (text.startsWith("?>", i)) {
          this.state.i += 2;
          this.state.inPhp = false;
          continue;
        }
      }
      if (profile.heredocs === true && this.tryHeredoc()) continue;
      if (this.tryComment()) continue;
      if (profile.id === "python" && this.tryPythonPrefixedString()) continue;
      if (profile.id === "rust" && this.tryRustRawString()) continue;
      if (profile.cppRawStrings === true && this.tryCppRawString()) continue;
      if (profile.longBrackets === true && this.tryLongBracketString()) continue;
      if (profile.charLiterals === true && this.tryCharLiteral()) continue;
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

    if (this.tryLineBlockComment()) return true;
    if (profile.longBrackets === true && this.tryLongBracketComment()) return true;

    const blockDefs = [...profile.blockComments].sort((a, b) => b.open.length - a.open.length);
    for (const def of blockDefs) {
      if (text.startsWith(def.open, i)) {
        this.parseBlockComment(def, def.open, "block");
        return true;
      }
    }

    const linePrefixes = [...profile.lineCommentPrefixes].sort((a, b) => b.length - a.length);
    for (const prefix of linePrefixes) {
      if (text.startsWith(prefix, i)) {
        this.parseLineComment(prefix, "line");
        return true;
      }
    }
    return false;
  }

  /** Ruby `=begin`/`=end` and Perl POD: delimited by whole lines at column zero. */
  private tryLineBlockComment(): boolean {
    const { text, profile } = this.state;
    const i = this.state.i;
    if (i > 0 && text[i - 1] !== "\n") return false;
    for (const def of profile.lineBlockComments ?? []) {
      if (!text.startsWith(def.open, i)) continue;
      const start = i;
      const innerStart = i + def.open.length;
      const closeAt = text.indexOf(`\n${def.close}`, innerStart);
      let innerEnd = text.length;
      if (closeAt >= 0) {
        innerEnd = closeAt + 1;
        const lineEnd = text.indexOf("\n", closeAt + 1);
        this.state.i = lineEnd < 0 ? text.length : lineEnd;
      } else {
        this.state.i = text.length;
      }
      this.state.comments.push({
        form: "block",
        attachment: "standalone",
        text: stripBlockDecoration(text.slice(innerStart, innerEnd)),
        delimiter: def.open,
        startLine: this.lineAt(start),
        endLine: this.lineAt(Math.max(start, this.state.i - 1)),
        startOffset: start,
        endOffset: this.state.i,
      });
      return true;
    }
    return false;
  }

  /** Lua long-bracket comments `--[[ ]]` / `--[==[ ]==]` at any bracket level. */
  private tryLongBracketComment(): boolean {
    const { text } = this.state;
    const i = this.state.i;
    const match = /^--\[(=*)\[/.exec(text.slice(i, i + 16));
    if (match === null) return false;
    const opener = match[0];
    const close = `]${match[1] ?? ""}]`;
    const innerStart = i + opener.length;
    const closeAt = text.indexOf(close, innerStart);
    const innerEnd = closeAt < 0 ? text.length : closeAt;
    this.state.i = closeAt < 0 ? text.length : closeAt + close.length;
    this.state.comments.push({
      form: "block",
      attachment: "standalone",
      text: stripBlockDecoration(text.slice(innerStart, innerEnd)),
      delimiter: opener,
      startLine: this.lineAt(i),
      endLine: this.lineAt(Math.max(i, this.state.i - 1)),
      startOffset: i,
      endOffset: this.state.i,
    });
    return true;
  }

  /** Lua long-bracket strings `[[ ]]` / `[==[ ]==]` at any bracket level. */
  private tryLongBracketString(): boolean {
    const { text } = this.state;
    const i = this.state.i;
    const match = /^\[(=*)\[/.exec(text.slice(i, i + 16));
    if (match === null) return false;
    const opener = match[0];
    const close = `]${match[1] ?? ""}]`;
    const innerStart = i + opener.length;
    const closeAt = text.indexOf(close, innerStart);
    const innerEnd = closeAt < 0 ? text.length : closeAt;
    this.state.i = closeAt < 0 ? text.length : closeAt + close.length;
    this.pushString({
      text: text.slice(innerStart, innerEnd),
      quoteKind: "raw",
      start: i,
      end: this.state.i,
      hasInterpolation: false,
      isDocstring: false,
    });
    return true;
  }

  /** C++ raw strings `(u8|u|U|L)?R"delim( ... )delim"`. */
  private tryCppRawString(): boolean {
    const { text } = this.state;
    const i = this.state.i;
    if (i > 0 && isIdentChar(text[i - 1] ?? "")) return false;
    const match = /^(?:u8|u|U|L)?R"([^()\s]{0,16})\(/.exec(text.slice(i, i + 40));
    if (match === null) return false;
    const close = `)${match[1] ?? ""}"`;
    const contentStart = i + match[0].length;
    const closeAt = text.indexOf(close, contentStart);
    const contentEnd = closeAt < 0 ? text.length : closeAt;
    this.state.i = closeAt < 0 ? text.length : closeAt + close.length;
    this.pushString({
      text: text.slice(contentStart, contentEnd),
      quoteKind: "raw",
      start: i,
      end: this.state.i,
      hasInterpolation: false,
      isDocstring: false,
    });
    return true;
  }

  /** Mask a shell/PHP/Perl/Ruby heredoc body until its closing tag line; fail open absent the tag. */
  private tryHeredoc(): boolean {
    const { text, profile } = this.state;
    const i = this.state.i;
    let php = false;
    let tag = "";
    let bodyStart = 0;
    if (profile.phpContext === true) {
      const match =
        /^<<<[ \t]*(?:"([A-Za-z_]\w*)"|'([A-Za-z_]\w*)'|([A-Za-z_]\w*))[ \t]*\r?\n/.exec(
          text.slice(i, i + 80),
        );
      if (match === null) return false;
      php = true;
      tag = match[1] ?? match[2] ?? match[3] ?? "";
      bodyStart = i + match[0].length;
    } else {
      if (text[i + 2] === "<" || text[i - 1] === "<") return false;
      const match = /^<<([-~]?)[ \t]*(?:"([^"\n]+)"|'([^'\n]+)'|\\?([A-Za-z_][A-Za-z0-9_]*))/.exec(
        text.slice(i, i + 80),
      );
      if (match === null) return false;
      tag = match[2] ?? match[3] ?? match[4] ?? "";
      const lineEnd = text.indexOf("\n", i);
      const rest = text.slice(i + match[0].length, lineEnd < 0 ? text.length : lineEnd);
      if (!/^[ \t]*(?:$|[|;&<>)#]|[.,]\w*)/.test(rest)) return false;
      if (lineEnd < 0) return false;
      bodyStart = lineEnd + 1;
    }
    if (tag === "") return false;
    let pos = bodyStart;
    while (pos <= text.length) {
      const nl = text.indexOf("\n", pos);
      const lineEndPos = nl < 0 ? text.length : nl;
      const line = text.slice(pos, lineEndPos);
      const trimmed = line.trim();
      const closing = php
        ? trimmed === tag || trimmed === `${tag};` || trimmed === `${tag},`
        : trimmed === tag;
      if (closing) {
        const tagAt = line.indexOf(tag);
        const endOffset = tagAt < 0 ? pos : pos + tagAt + tag.length;
        this.state.i = endOffset;
        this.pushString({
          text: text.slice(bodyStart, pos),
          quoteKind: "raw",
          start: i,
          end: endOffset,
          hasInterpolation: false,
          isDocstring: false,
        });
        return true;
      }
      if (nl < 0) break;
      pos = nl + 1;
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
    const match = /^(?:br|r)(#*)"/.exec(text.slice(i, i + 32));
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
      isDocstring: false,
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
    const { text } = this.state;
    const start = this.state.i;
    this.state.i += def.quote.length;
    const contentStart = this.state.i;
    const raw = options.raw ?? def.raw;
    const close = def.close ?? def.quote;
    const escapeKind = def.escape ?? (raw ? "none" : "backslash");
    const templateInterp = def.interpolation === "${}";
    const hashInterp = def.interpolation === "#{}";
    const fstring = options.fstring === true && def.interpolation === "{}";
    let hasInterpolation = false;
    let closed = false;

    while (this.state.i < text.length) {
      const i = this.state.i;
      const ch = text[i] ?? "";
      if (escapeKind === "backslash" && ch === "\\") {
        this.state.i += 2;
        continue;
      }
      if (escapeKind === "double-single" && text.startsWith("''", i)) {
        this.state.i += 2;
        continue;
      }
      if (escapeKind === "double-double" && text.startsWith('""', i)) {
        this.state.i += 2;
        continue;
      }
      if (hashInterp && text.startsWith("#{", i)) {
        hasInterpolation = true;
        this.state.i += 2;
        this.scanCode(true);
        if (text[this.state.i] === "}") this.state.i++;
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
      if (text.startsWith(close, i)) {
        closed = true;
        break;
      }
      if (!def.multiline && ch === "\n") break;
      this.state.i++;
    }

    const contentEnd = this.state.i;
    if (closed) this.state.i += close.length;
    this.pushString({
      text: text.slice(contentStart, contentEnd),
      quoteKind: options.quoteKindOverride ?? def.kind,
      start,
      end: this.state.i,
      hasInterpolation,
      multiline: def.multiline,
      isDocstring: this.isDocstringString(def, start),
    });
  }

  private pushString(fields: {
    text: string;
    quoteKind: StringQuoteKind;
    start: number;
    end: number;
    hasInterpolation: boolean;
    multiline?: boolean;
    isDocstring: boolean;
  }): void {
    this.state.strings.push({
      text: fields.text,
      quoteKind: fields.quoteKind,
      multiline: fields.multiline ?? fields.text.includes("\n"),
      hasInterpolation: fields.hasInterpolation,
      isDocstring: fields.isDocstring,
      startLine: this.lineAt(fields.start),
      endLine: this.lineAt(Math.max(fields.start, fields.end - 1)),
      startOffset: fields.start,
      endOffset: fields.end,
    });
    this.noteSignificant('"');
  }

  /**
   * Whether a triple-quoted string is a docstring for this profile: Python statement
   * position, Julia bare string, or a string after a doc marker (Elixir `@doc`...).
   */
  private isDocstringString(def: StringDef, start: number): boolean {
    if (def.kind !== "triple-single" && def.kind !== "triple-double") return false;
    const { text, profile } = this.state;
    if (profile.statementDocstringStrings === true && this.isPythonDocstringPosition(start)) {
      return true;
    }
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const beforeOnLine = text.slice(lineStart, start).trim();
    if (profile.bareTripleDocstrings === true && beforeOnLine === "") return true;
    for (const marker of profile.docstringMarkers ?? []) {
      if (beforeOnLine.startsWith(marker)) return true;
      const lines = text.slice(0, lineStart).split("\n");
      for (let idx = lines.length - 1; idx >= 0; idx--) {
        const trimmed = (lines[idx] ?? "").trim();
        if (trimmed === "") continue;
        if (trimmed.startsWith(marker)) return true;
        break;
      }
    }
    return false;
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
    inPhp: false,
  };
  new Scanner(state).run();
  state.comments.sort((a, b) => a.startOffset - b.startOffset);
  state.strings.sort((a, b) => a.startOffset - b.startOffset);
  return { comments: state.comments, strings: state.strings };
}
