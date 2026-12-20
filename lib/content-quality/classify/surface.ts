/**
 * Surface classifier (proposal section 4.3): turns lexer spans plus lexical context
 * into `ContentItem`s, or abstains. Bounds from the profile apply here: excluded
 * paths, directive comments, generated-file markers, non-linguistic strings, items
 * over `MAX_ITEM_BYTES`, and totals over `maxContentBytesPerCall` are skipped
 * (never truncated into invalid content).
 *
 * Attachment is lexical: a document-form comment immediately before a declaration
 * (no blank line between) is a docstring candidate; Python docstrings arrive as
 * triple-quoted strings at declaration-body start. Strings are classified only via
 * structural anchors, or name anchors for `ui.copy`/`cli.text` — never `docs` or
 * `agent.tool`. Markdown files yield one `docs` item per prose paragraph (code
 * fences excluded); headings and links stay available via `extract/docs.ts` for the
 * reference detectors. `siblingTexts` carries the other string items of this batch
 * (one classify call); cross-file siblings are the caller's job to merge.
 */

import { parseMarkdown } from "../extract/docs.ts";
import type { LanguageFamily, LanguageProfile } from "../extract/languages.ts";
import type {
  AnchorKind,
  ContentItem,
  ContentItemContext,
  ExtractedComment,
  LexerResult,
} from "../extract/types.ts";
import { DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES, type Surface } from "../policy/catalog.ts";
import { type ContentQualityProfile, MAX_ITEM_BYTES } from "../policy/profile.ts";
import { isDirectiveComment, isExcludedPath } from "./exclusions.ts";

export interface ClassifyChange {
  added: string;
  hunkOldText?: string;
  hunkNewText?: string;
  oldText?: string;
  newText?: string;
  wholeFile?: boolean;
}

export interface ClassifyInput {
  file: string;
  /** The added text the spans were scanned from (lines are local to this text). */
  text: string;
  language: LanguageProfile | null;
  items: LexerResult;
  change: ClassifyChange;
  origin: { toolCallId: string; toolName: string };
  profile: ContentQualityProfile;
}

const GENERATED_MARKER = /@generated|code\s+generated|auto-?generated|do not edit/i;
const ADJACENT_WINDOW_LINES = 20;

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Whether a string is linguistic content worth classifying (proposal section 4.3):
 * prose has letters and whitespace. Single tokens, identifiers, URLs, paths,
 * regex-shaped literals, SQL statements, and format-specifier-only strings are not.
 */
export function isLingualContent(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return false;
  if (!/\p{L}/u.test(trimmed)) return false;
  if (/^(?:https?:\/\/|www\.)/i.test(trimmed)) return false;
  if (/^\S+:\/\/\S+$/.test(trimmed)) return false;
  if (/^[/~]?[\w.-]+(?:[/\\][\w.-]+)+$/.test(trimmed)) return false;
  if (/^\/\S+\/[a-z]*$/i.test(trimmed)) return false;
  if (
    /\b(?:select\b[^;]*\bfrom|insert\s+into|update\s+\w+\s+set|delete\s+from|create\s+table|alter\s+table|drop\s+table)\b/i.test(
      trimmed,
    )
  ) {
    return false;
  }
  const withoutFormats = trimmed
    .replace(/\$\{[^}]*\}|\{[^}]*\}|%\{[^}]*\}|%\d*\$?[a-zA-Z%]/g, " ")
    .trim();
  if (!/\p{L}/u.test(withoutFormats)) return false;
  if (!/\s/.test(withoutFormats)) return false;
  return true;
}

interface DeclarationInfo {
  kind: string;
  name: string;
  isExported: boolean;
}

function detectDeclaration(line: string, family: LanguageFamily): DeclarationInfo | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;

  if (family === "python") {
    const fn = trimmed.match(/^(?:async\s+def|def)\s+(\w+)\s*\(/);
    if (fn?.[1] !== undefined) return { kind: "function", name: fn[1], isExported: false };
    const cls = trimmed.match(/^class\s+(\w+)/);
    if (cls?.[1] !== undefined) return { kind: "class", name: cls[1], isExported: false };
    return null;
  }

  if (family === "go") {
    const fn = trimmed.match(/^func\s+(?:\([^)]*\)\s*)?(\w+)\s*\(/);
    if (fn?.[1] !== undefined) {
      return { kind: "function", name: fn[1], isExported: /^[A-Z]/.test(fn[1]) };
    }
    const type = trimmed.match(/^type\s+(\w+)\s+(\w+)/);
    if (type?.[1] !== undefined) {
      return { kind: "type", name: type[1], isExported: /^[A-Z]/.test(type[1]) };
    }
    const variable = trimmed.match(/^(?:var|const)\s+(\w+)/);
    if (variable?.[1] !== undefined) {
      return { kind: "variable", name: variable[1], isExported: /^[A-Z]/.test(variable[1]) };
    }
    return null;
  }

  if (family === "rust") {
    const fn = trimmed.match(/^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/);
    if (fn?.[2] !== undefined) {
      return { kind: "function", name: fn[2], isExported: fn[1] !== undefined };
    }
    const item = trimmed.match(/^(pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type)\s+(\w+)/);
    if (item?.[3] !== undefined) {
      return { kind: item[2] ?? "type", name: item[3], isExported: item[1] !== undefined };
    }
    if (/^impl\b/.test(trimmed)) return { kind: "impl", name: "", isExported: false };
    return null;
  }

  if (family === "shell") {
    const fn = trimmed.match(/^function\s+(\w+)/) ?? trimmed.match(/^(\w+)\s*\(\)\s*\{?/);
    if (fn?.[1] !== undefined) return { kind: "function", name: fn[1], isExported: false };
    return null;
  }

  // TypeScript/JavaScript and the generic C-like family share declaration keywords.
  const fn = trimmed.match(/^(export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+(\w+)\s*[(<]/);
  if (fn?.[2] !== undefined) {
    return { kind: "function", name: fn[2], isExported: fn[1] !== undefined };
  }
  const cls = trimmed.match(/^(export\s+)?(?:abstract\s+)?(?:class|interface|enum|record)\s+(\w+)/);
  if (cls?.[2] !== undefined) {
    return {
      kind: cls[0].includes("interface") ? "interface" : cls[0].includes("enum") ? "enum" : "class",
      name: cls[2],
      isExported: cls[1] !== undefined,
    };
  }
  const type = trimmed.match(/^(export\s+)?(type)\s+(\w+)\s*(?:=|<)/);
  if (type?.[3] !== undefined) {
    return { kind: "type", name: type[3], isExported: type[1] !== undefined };
  }
  const variable = trimmed.match(/^(export\s+)?(?:const|let|var|val)\s+(\w+)\s*(?::[^=]+)?=/);
  if (variable?.[2] !== undefined) {
    return { kind: "variable", name: variable[2], isExported: variable[1] !== undefined };
  }
  const method = trimmed.match(
    /^((?:(?:public|private|protected|static|final|abstract|synchronized|override|async|virtual)\s+)*)(?:<[^>]*>\s*)?([\w<>[\].]+)\s+(\w+)\s*\(/,
  );
  if (method?.[3] !== undefined) {
    const modifiers = method[1] ?? "";
    return {
      kind: "function",
      name: method[3],
      isExported: /\bpublic\b/.test(modifiers),
    };
  }
  return null;
}

function docConventionFor(profile: LanguageProfile, form: string): string {
  if (profile.family === "python") return "pep257";
  if (profile.family === "go") return "godoc";
  if (profile.family === "rust") return "rustdoc";
  if (profile.family === "typescript") return form === "doc-block" ? "jsdoc" : "tsdoc";
  return "doc-comment";
}

interface CommentUnit {
  form: ExtractedComment["form"];
  attachment: ExtractedComment["attachment"];
  text: string;
  delimiter?: string;
  startLine: number;
  endLine: number;
}

function groupComments(comments: ExtractedComment[]): CommentUnit[] {
  const units: CommentUnit[] = [];
  for (const comment of comments) {
    const prev = units[units.length - 1];
    if (
      prev !== undefined &&
      prev.form === "doc-line" &&
      comment.form === "doc-line" &&
      comment.startLine === prev.endLine + 1
    ) {
      prev.text = `${prev.text}\n${comment.text}`;
      prev.endLine = comment.endLine;
      continue;
    }
    units.push({
      form: comment.form,
      attachment: comment.attachment,
      text: comment.text,
      ...(comment.delimiter !== undefined ? { delimiter: comment.delimiter } : {}),
      startLine: comment.startLine,
      endLine: comment.endLine,
    });
  }
  return units;
}

export function classify(input: ClassifyInput): ContentItem[] {
  const { file, text, language, items, profile } = input;
  if (!profile.enabled) return [];
  if (isExcludedPath(file, profile.exclusions)) return [];
  const head = text.split("\n").slice(0, 5).join("\n");
  if (GENERATED_MARKER.test(head)) return [];
  if (language === null) return [];

  const lines = text.split("\n");
  const lineStarts: number[] = [0];
  for (let idx = 0; idx < text.length; idx++) {
    if (text[idx] === "\n") lineStarts.push(idx + 1);
  }

  const change = {
    added: input.change.added,
    ...((input.change.hunkOldText ?? input.change.oldText) !== undefined
      ? { hunkOldText: input.change.hunkOldText ?? input.change.oldText }
      : {}),
    ...((input.change.hunkNewText ?? input.change.newText) !== undefined
      ? { hunkNewText: input.change.hunkNewText ?? input.change.newText }
      : {}),
  };

  const collected: ContentItem[] = [];
  let totalBytes = 0;
  const tryAdd = (item: ContentItem): void => {
    if (!profile.surfaces.includes(item.surface)) return;
    const bytes = byteLength(item.text);
    if (bytes > MAX_ITEM_BYTES) return;
    if (totalBytes + bytes > profile.maxContentBytesPerCall) return;
    totalBytes += bytes;
    collected.push(item);
  };

  const makeItem = (
    surface: Surface,
    subtype: string,
    textValue: string,
    startLine: number,
    endLine: number,
    context: ContentItemContext,
    confidence: ContentItem["confidence"],
  ): ContentItem => ({
    surface,
    subtype,
    text: textValue,
    normalized: normalize(textValue),
    location: { file, startLine, endLine },
    context,
    change,
    origin: input.origin,
    confidence,
  });

  // Markdown: paragraphs are the docs items; fences/headings/links are structure.
  if (language.markup === "markdown") {
    const doc = parseMarkdown(file, text, () => false);
    for (const paragraph of doc.paragraphs) {
      if (!isLingualContent(paragraph.text)) continue;
      tryAdd(
        makeItem(
          "docs",
          doc.genre,
          paragraph.text,
          paragraph.startLine,
          paragraph.endLine,
          {
            genre: doc.genre,
          },
          "structural",
        ),
      );
    }
    return collected;
  }

  const commentLines = new Set<number>();
  for (const comment of items.comments) {
    for (let line = comment.startLine; line <= comment.endLine; line++) commentLines.add(line);
  }
  /** Text of a line with comment portions removed (for declaration scanning). */
  const codeLineText = (lineNumber: number): string => {
    const raw = lines[lineNumber - 1] ?? "";
    for (const comment of items.comments) {
      if (lineNumber < comment.startLine || lineNumber > comment.endLine) continue;
      if (comment.startLine === comment.endLine && comment.startLine === lineNumber) {
        return raw.slice(0, Math.max(0, comment.startOffset - (lineStarts[lineNumber - 1] ?? 0)));
      }
      if (lineNumber > comment.startLine) return "";
      if (lineNumber === comment.startLine) {
        return raw.slice(0, Math.max(0, comment.startOffset - (lineStarts[lineNumber - 1] ?? 0)));
      }
    }
    return raw;
  };

  const declarationAbove = (beforeLine: number): DeclarationInfo | null => {
    for (let line = beforeLine - 1; line >= 1; line--) {
      const info = detectDeclaration(codeLineText(line), language.family);
      if (info?.name) return info;
    }
    return null;
  };

  const adjacentWindow = (fromLine: number): string => {
    const collectedLines: string[] = [];
    for (
      let line = fromLine;
      line <= lines.length && collectedLines.length < ADJACENT_WINDOW_LINES;
      line++
    ) {
      const raw = lines[line - 1] ?? "";
      if (collectedLines.length > 0 && raw.trim() === "") break;
      collectedLines.push(raw.trimEnd());
    }
    return collectedLines.join("\n").trim();
  };

  const nextCodeLine = (afterLine: number): number | null => {
    for (let line = afterLine + 1; line <= lines.length; line++) {
      if (codeLineText(line).trim() !== "") return line;
    }
    return null;
  };

  const hasCodeBefore = (line: number): boolean => {
    for (let candidate = 1; candidate < line; candidate++) {
      if (codeLineText(candidate).trim() !== "") return true;
    }
    return codeLineText(line).trim() !== "";
  };

  for (const unit of groupComments(items.comments)) {
    const body = unit.text.trim();
    if (body === "") continue;
    const candidates = [
      unit.text,
      ...(unit.delimiter !== undefined ? [`${unit.delimiter}${unit.text}`] : []),
    ];
    if (candidates.some((c) => isDirectiveComment(c, DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES))) {
      continue;
    }

    const followingLine = nextCodeLine(unit.endLine);
    const blankBetween =
      followingLine !== null &&
      lines.slice(unit.endLine, followingLine - 1).some((line) => line.trim() === "");
    const declaration =
      followingLine !== null && !blankBetween
        ? detectDeclaration(codeLineText(followingLine), language.family)
        : null;
    const isDocForm =
      unit.form === "doc-block" ||
      unit.form === "doc-line" ||
      (language.attachedLineCommentsAreDoc === true && unit.form === "line");

    if (
      unit.attachment !== "trailing" &&
      isDocForm &&
      declaration !== null &&
      followingLine !== null
    ) {
      const context: ContentItemContext = {
        declarationKind: declaration.kind,
        isExported: declaration.isExported,
        adjacentCode: adjacentWindow(followingLine),
        docConvention: docConventionFor(language, unit.form),
      };
      if (declaration.name !== "") context.enclosingSymbol = declaration.name;
      tryAdd(
        makeItem("docstring", unit.form, body, unit.startLine, unit.endLine, context, "structural"),
      );
      continue;
    }

    let subtype: string;
    const immediateCode = followingLine === unit.endLine + 1;
    if (unit.attachment === "trailing") subtype = "trailing";
    else if (!immediateCode && !hasCodeBefore(unit.startLine)) subtype = "header";
    else if (unit.form === "block" || unit.form === "doc-block") subtype = "block";
    else if (immediateCode || unit.attachment === "leading") subtype = "leading";
    else subtype = "standalone";

    const context: ContentItemContext = {};
    const enclosing = declarationAbove(unit.startLine);
    if (enclosing?.name) {
      context.enclosingSymbol = enclosing.name;
      context.declarationKind = enclosing.kind;
      context.isExported = enclosing.isExported;
    }
    if (unit.attachment === "trailing") {
      const sameLine = codeLineText(unit.startLine).trim();
      if (sameLine !== "") context.adjacentCode = sameLine;
    } else if (followingLine !== null) {
      context.adjacentCode = adjacentWindow(followingLine);
    }
    tryAdd(makeItem("comment", subtype, body, unit.startLine, unit.endLine, context, "structural"));
  }

  const stringItemsStart = collected.length;
  for (const stringItem of items.strings) {
    const body = stringItem.text.trim();
    if (stringItem.isDocstring === true) {
      if (body === "") continue;
      const declaration = declarationAbove(stringItem.startLine);
      const context: ContentItemContext = { docConvention: "pep257" };
      if (declaration?.name) {
        context.enclosingSymbol = declaration.name;
        context.declarationKind = declaration.kind;
        context.isExported = declaration.isExported;
      }
      tryAdd(
        makeItem(
          "docstring",
          "python-docstring",
          body,
          stringItem.startLine,
          stringItem.endLine,
          context,
          "structural",
        ),
      );
      continue;
    }

    if (!isLingualContent(stringItem.text)) continue;
    const anchor = stringItem.anchor;
    if (anchor.kind === "unknown" || anchor.confidence === "none") continue;

    let surface: Surface;
    let subtype: string;
    switch (anchor.kind) {
      case "error":
      case "stderr":
        surface = "cli.text";
        subtype = "error";
        break;
      case "help":
        surface = "cli.text";
        subtype = "help";
        break;
      case "log":
        surface = "cli.text";
        subtype = "log";
        break;
      case "ui":
        surface = "ui.copy";
        subtype = anchor.detail ?? "ui";
        break;
      case "tool-description":
        surface = "agent.tool";
        subtype = anchor.detail ?? "description";
        break;
      default:
        continue;
    }
    // Name-based anchors may only decide ui.copy/cli.text (proposal section 4.3).
    if (anchor.confidence === "name" && surface !== "ui.copy" && surface !== "cli.text") continue;

    const context: ContentItemContext = { anchorKind: anchor.kind as AnchorKind };
    const enclosing = declarationAbove(stringItem.startLine);
    if (enclosing?.name) context.enclosingSymbol = enclosing.name;
    const ownLine = (lines[stringItem.startLine - 1] ?? "").trim();
    if (ownLine !== "") context.adjacentCode = ownLine;
    tryAdd(
      makeItem(
        surface,
        subtype,
        body,
        stringItem.startLine,
        stringItem.endLine,
        context,
        anchor.confidence,
      ),
    );
  }

  const stringItems = collected.slice(stringItemsStart);
  stringItems.forEach((item, index) => {
    item.context.siblingTexts = stringItems
      .filter((_, other) => other !== index)
      .map((other) => other.text);
  });

  collected.sort((a, b) => a.location.startLine - b.location.startLine);
  return collected;
}
