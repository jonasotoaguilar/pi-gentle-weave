/**
 * Structural objective detector (proposal section 5, structural strategy): commented-out
 * code shape. Pure: file text arrives through the context (`hunks`), never disk I/O.
 */

import { type LanguageProfile, profileForPath } from "../extract/languages.ts";
import type { ContentItem } from "../extract/types.ts";
import { findingFromItem, paramStrings, snippet } from "./helpers.ts";
import type { DetectContext, Detector } from "./types.ts";

function itemsOn(ctx: DetectContext, surfaces: readonly string[]): ContentItem[] {
  // Directive items (subtype `directive`) are machine-handled text: only CQ-COM-011
  // reads them, every other structural detector ignores them here.
  return ctx.items.filter(
    (item) => surfaces.includes(item.surface) && item.subtype !== "directive",
  );
}

// ---------------------------------------------------------------------------
// CQ-COM-001 — commented-out code shape
// Boundary: only `comment` items are considered, so code examples inside docstrings/other
// surfaces never fire. Matching is language-agnostic: item text arrives with the comment
// syntax already stripped by the lexer, and the per-language profile
// (`lib/content-quality/extract/languages.ts`) supplies only the family facts a shape
// needs — whether the family is brace-structured (`symbolEndStrategy: "braces"`), a bare command line is a
// statement (shell profile), or the file is a data format whose comments are config
// prose, not statements (a `line`-strategy profile with no declaration keywords, e.g.
// YAML/TOML, abstains entirely). No shape is keyed to one language's punctuation: a
// trailing `;` is sufficient evidence of a complete statement where it exists, never a
// requirement.
//
// Before matching, doc inline markup is removed from the line: JSDoc-style `{@tag ...}`
// inline tags (`{@link}`, `{@linkcode}`, `{@linkplain}`, `{@code}`, ...) and
// backtick-quoted spans, so documentation prose that merely mentions code never fires.
//
// A line then needs a complete statement shape occupying the line, not a fragment:
//   - assignment: a declaration (with or without a type), a plain or walrus (`:=`)
//     assignment, or a lowercase-name assignment, whose right-hand side is one complete
//     expression — balanced delimiters, no trailing continuation punctuation
//     (`,`, `(`, `[`, `{`, `:`, operators), and no trailing prose words after the
//     expression (whitespace inside brackets or quotes is fine). Multi-line statement
//     openers (a commented block opening on this line and continuing below) do not fire
//     on the opener line alone; that abstention is what keeps quoted shape diagrams
//     like a multi-line `const ROLE = { ... }` example from firing.
//   - call statement: the whole line is one parenthesised call (optional terminator),
//     or — shell profile only — one bare command invocation with no sentence-final
//     punctuation. In shell files any bare `word args...` line reads as a command; that
//     is the documented cost of the shell shape, since shell has no other statement
//     punctuation to distinguish prose from commands. Two documentation shapes are
//     exempt in every family: a usage signature (`name <arg> <arg> [opt]`, whose
//     arguments are angle-bracket placeholders rather than values) and, for the shell
//     bare-command shape, prose carrying a multi-word parenthetical
//     (`Everything (scratch repos, logs) lives under one dir`) — a parenthetical
//     group following a bare word and more prose is an aside, not a subshell, in any
//     comment syntax. Real commands (`echo hi`, `git commit -m "x"`) still fire.
//   - brace block: only in `braces`-strategy families, and only a block header
//     (keyword-led or call-led opener, or `} else {`-style continuation) or a whole-line
//     `{ ... }` block containing a statement. A lone closing brace never fires: it is
//     indistinguishable from a diagram or shape illustration. Brace-less families
//     abstain from this shape (documented abstention) and rely on assignment/call
//     shapes, which are syntax-agnostic.
// ---------------------------------------------------------------------------

interface CodeShapeHit {
  line: string;
  offset: number;
  kind: string;
}

/** Remove doc inline markup (JSDoc `{@tag ...}` tags and backtick spans) from a line. */
function stripInlineMarkup(line: string): string {
  return line.replace(/\{@[\w-]+\b[^}]*\}/g, " ").replace(/`[^`]*`/g, " ");
}

/**
 * True when the right-hand side of an assignment on this line is one complete expression:
 * balanced delimiters, no continuation ending, and no prose trailing the expression.
 * A trailing `;` (where the family uses one) is sufficient but never required.
 */
function isCompleteAssignment(code: string): boolean {
  const trimmed = code.trim();
  if (trimmed.endsWith(";")) return true;
  const eq = trimmed.indexOf("=");
  if (eq < 0) return false;
  const rhs = trimmed.slice(eq + 1).trim();
  if (rhs === "" || /[,([{:=+\-*/%<>!&|?.]$/.test(rhs)) return false;
  const bracketed = rhs.startsWith("{") || rhs.startsWith("[");
  let depth = 0;
  let quote = "";
  for (let idx = 0; idx < rhs.length; idx++) {
    const ch = rhs[idx] ?? "";
    if (quote !== "") {
      if (ch === "\\") idx++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) return false;
    } else if (/\s/.test(ch) && depth === 0 && !bracketed) {
      return false;
    }
  }
  if (depth !== 0 || quote !== "") return false;
  if (bracketed) return rhs.endsWith("}") || rhs.endsWith("]");
  return true;
}

const OP = String.raw`(?:\:=|[-+*/%]?=)(?!=)`;
const DECL_ASSIGNMENT = new RegExp(
  `^(?:const|let|var|final|val)\\s+(?:mut\\s+|readonly\\s+|late\\s+|final\\s+)?[A-Za-z_$][\\w$]*\\s*${OP}\\s*\\S`,
);
const PLAIN_ASSIGNMENT = new RegExp(
  `^[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*|\\[[^\\]]+\\])*\\s*${OP}\\s*(?:["'\`\\d({\\[+-]|[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*\\s*(?:\\(|=))`,
);
const TYPED_ASSIGNMENT = new RegExp(
  `^(?:[A-Za-z_$][\\w$]*(?:<[^<>]+>)?(?:\\[\\])?\\*?\\s+){1,5}[A-Za-z_$][\\w$]*\\s*${OP}\\s*\\S`,
);
const LOWER_ASSIGNMENT = new RegExp(`^[a-z_][\\w$]*\\s*${OP}\\s*\\S+`);

const CALL_STATEMENT =
  /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*(?:\[[^\]]+\])?)*\s*\((?:[^()]|\([^()]*\))*\)\s*;?$/;
// Sentence starters whose "call" is prose syntax ("Use `x(y)` for ..."), never a statement.
const PROSE_CALL_STARTER = /^(?:Return|Returns|Use|Note|See|The|This|That|If|When)\b/;

/** A usage signature: a name followed by angle-bracket placeholders (optionally a bracketed optional). */
function isUsageSignature(code: string): boolean {
  const placeholders = code.match(/<[^<>\s]+>/g) ?? [];
  if (placeholders.length >= 2 && /^[A-Za-z_][\w-]*\s+(?:<[^<>\s]+>\s*)+/.test(code)) return true;
  return (
    placeholders.length >= 1 &&
    /^\[[^\]]+\]$/.test(code.split(/\s+/).at(-1) ?? "") &&
    /^[A-Za-z_][\w-]*\s+(?:<[^<>\s]+>\s*)+/.test(code)
  );
}

/** A multi-word parenthetical aside after a bare word, followed by more prose: `Everything (…) lives …`. */
const PROSE_PARENTHETICAL = /[A-Za-z0-9_]\s+\([^()]*\s[^()]*\)\s+\S/;

/** Block-header shapes for `braces`-strategy families (see boundary above). */
function isBraceBlock(code: string): boolean {
  if (/^\}\s*(?:else|catch|finally)\b[^;]*\{/.test(code)) return true;
  const braceAt = code.indexOf("{");
  if (braceAt < 0) return false;
  const before = code.slice(0, braceAt).trim();
  // Call-led or declaration-led opener ending in a parenthesised header: `if (ready)`,
  // `function foo()`, `public static void f()`, `foo()`.
  if (/^(?:[A-Za-z_$][\w$]*\s+)*[A-Za-z_$][\w$]*\s*\([^()]*\)$/.test(before)) return true;
  if (/^\([^()]*\)$/.test(before)) return true;
  // Keyword-led declaration opener with a name after the keyword: `class Foo`,
  // `pub struct Foo`, `impl Bar`. The keyword must not be the last token before `{`,
  // so prose like "the options object {" never qualifies.
  if (
    /^(?:[A-Za-z_$][\w$]*\s+){0,4}(?:class|interface|enum|struct|trait|impl|namespace|union|record|protocol|extension)\s+[A-Za-z_$][\w$<>[\].*]*$/.test(
      before,
    )
  ) {
    return true;
  }
  // Whole-line block fragment containing a statement: `{ save(); }`.
  if (/^\{.*\}$/.test(code.trim())) {
    const inner = code.slice(code.indexOf("{") + 1, code.lastIndexOf("}"));
    if (inner.includes(";") || /[A-Za-z_$][\w$]*\s*\(/.test(inner)) return true;
  }
  return false;
}

function commentedCodeHits(text: string, profile: LanguageProfile | null): CodeShapeHit[] {
  const hits: CodeShapeHit[] = [];
  const bracesOk = profile?.symbolEndStrategy === "braces";
  let offset = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    const lineOffset = offset;
    offset += rawLine.length + 1;
    if (line === "") continue;
    const code = stripInlineMarkup(line).trim().replace(/\s+/g, " ");
    if (code === "") continue;
    const assignment =
      DECL_ASSIGNMENT.test(code) ||
      PLAIN_ASSIGNMENT.test(code) ||
      TYPED_ASSIGNMENT.test(code) ||
      LOWER_ASSIGNMENT.test(code);
    if (assignment) {
      if (isCompleteAssignment(code)) hits.push({ line, offset: lineOffset, kind: "assignment" });
      continue;
    }
    if (isUsageSignature(code)) continue;
    if (CALL_STATEMENT.test(code) && !PROSE_CALL_STARTER.test(code)) {
      hits.push({ line, offset: lineOffset, kind: "call statement" });
      continue;
    }
    // Shell profile only: a bare command invocation is the statement shape.
    if (
      profile?.id === "shell" &&
      /^[A-Za-z_][\w-]*(?:\s+\S+)+$/.test(code) &&
      !/[.!?:]$/.test(code) &&
      !PROSE_PARENTHETICAL.test(code)
    ) {
      hits.push({ line, offset: lineOffset, kind: "call statement" });
      continue;
    }
    if (bracesOk && isBraceBlock(code)) {
      hits.push({ line, offset: lineOffset, kind: "brace block" });
    }
  }
  return hits;
}

export const com001Detector: Detector = {
  ruleId: "CQ-COM-001",
  detect(ctx) {
    const shapes = paramStrings("CQ-COM-001", "shapes");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment"])) {
      const profile = profileForPath(item.location.file);
      // Data formats (YAML/TOML/INI-style `line` profiles with no declaration syntax):
      // their `#`/`;` comments are config prose, and no statement shape is
      // distinguishable from prose there — abstain (documented abstention).
      if (
        profile !== null &&
        profile.symbolEndStrategy === "line" &&
        profile.declarationKeywords.length === 0
      ) {
        continue;
      }
      for (const hit of commentedCodeHits(item.text, profile)) {
        if (hit.kind === "assignment" && shapes.length > 0 && !shapes.includes("assignment"))
          continue;
        if (hit.kind === "call statement" && shapes.length > 0 && !shapes.includes("call"))
          continue;
        if (hit.kind === "brace block" && shapes.length > 0 && !shapes.includes("block-braces"))
          continue;
        findings.push(
          findingFromItem(
            "CQ-COM-001",
            item,
            snippet(hit.line),
            `commented-out code shape: ${hit.kind}`,
            hit.offset,
          ),
        );
      }
    }
    return findings;
  },
};
