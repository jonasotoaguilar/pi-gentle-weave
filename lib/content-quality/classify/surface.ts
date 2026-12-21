/**
 * Surface classifier (proposal section 4.3, T9): turns lexer spans plus lexical context
 * into `ContentItem`s, or abstains. Bounds from the profile apply here: excluded
 * paths, generated-file markers, non-linguistic strings, items
 * over `MAX_ITEM_BYTES`, and totals over `maxContentBytesPerCall` are skipped
 * (never truncated into invalid content).
 *
 * Attachment is lexical and profile-driven: a document-form comment immediately
 * before a declaration of that language (no blank line between; intervening
 * decorator/annotation lines are skipped) is a docstring. Statement keywords
 * (`if`, `return`, ...) never count as declarations, so a doc comment before a
 * statement stays a plain comment. Inner doc comments (Rust `//!`/`/*!`) and
 * file-head doc blocks attach to the file/module as docstrings. Python docstrings
 * arrive as triple-quoted strings at declaration-body start (likewise Julia bare
 * triple strings and Elixir `@doc` strings). Strings are classified only via
 * those forms; every other string is lexical context (masked so comment tokens
 * inside strings never count) and is never emitted as an item.
 */

import type { LanguageProfile } from "../extract/languages.ts";
import { buildSymbolIndex, type DeclarationInfo, detectDeclaration } from "../extract/symbols.ts";
import type {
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

function docConventionFor(profile: LanguageProfile, form: string): string {
  if ((profile.id === "typescript" || profile.id === "javascript") && form === "doc-block") {
    return "jsdoc";
  }
  if (profile.docConvention !== undefined) return profile.docConvention;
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
      comment.startLine === prev.endLine + 1 &&
      prev.delimiter === comment.delimiter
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

  // Symbol ownership: reuse the symbol index instead of duplicating attachment
  // detection here; every emitted item gains `context.owner` from it where known.
  const symbolIndex = buildSymbolIndex(language, text, items);
  const ownerByStartLine = new Map<number, ContentItemContext["owner"]>();
  for (const symbol of symbolIndex.symbols) {
    const owner = {
      kind: "symbol" as const,
      name: symbol.name,
      declStartLine: symbol.declStartLine,
    };
    for (const span of [...symbol.attachedComments, ...symbol.bodyComments]) {
      if (!ownerByStartLine.has(span.startLine)) ownerByStartLine.set(span.startLine, owner);
    }
  }
  for (const span of symbolIndex.fileComments) {
    if (!ownerByStartLine.has(span.startLine))
      ownerByStartLine.set(span.startLine, { kind: "file" });
  }
  const ownerFor = (startLine: number, enclosingSymbol?: string) => {
    const direct = ownerByStartLine.get(startLine);
    if (direct !== undefined) return direct;
    if (enclosingSymbol !== undefined && enclosingSymbol !== "") {
      let best: (typeof symbolIndex.symbols)[number] | null = null;
      for (const symbol of symbolIndex.symbols) {
        if (symbol.name !== enclosingSymbol || symbol.declStartLine > startLine) continue;
        if (best === null || symbol.declStartLine > best.declStartLine) best = symbol;
      }
      if (best !== null) {
        return { kind: "symbol" as const, name: best.name, declStartLine: best.declStartLine };
      }
    }
    return undefined;
  };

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
  ): ContentItem => {
    if (context.owner === undefined) {
      const owner = ownerFor(startLine, context.enclosingSymbol);
      if (owner !== undefined) context.owner = owner;
    }
    return {
      surface,
      subtype,
      text: textValue,
      normalized: normalize(textValue),
      location: { file, startLine, endLine },
      context,
      change,
      origin: input.origin,
      confidence,
    };
  };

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
      const info = detectDeclaration(codeLineText(line), language);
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
      if (commentLines.has(line)) continue;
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

  /** Decorator/annotation lines between a doc comment and its declaration. */
  const isDecoratorLine = (code: string): boolean => {
    const trimmed = code.trim();
    return trimmed.startsWith("@") || trimmed.startsWith("#[") || trimmed.startsWith("#![");
  };

  const declarationAfter = (firstLine: number): { info: DeclarationInfo; line: number } | null => {
    let line = firstLine;
    for (let hops = 0; hops < 8 && line <= lines.length; hops++) {
      const code = codeLineText(line);
      if (isDecoratorLine(code)) {
        line++;
        continue;
      }
      const info = detectDeclaration(code, language);
      return info === null ? null : { info, line };
    }
    return null;
  };

  for (const unit of groupComments(items.comments)) {
    const body = unit.text.trim();
    if (body === "") continue;
    const candidates = [
      unit.text,
      ...(unit.delimiter !== undefined ? [`${unit.delimiter}${unit.text}`] : []),
    ];
    // Directive comments are still emitted, always as a `comment` item with
    // subtype `directive` (never a docstring): CQ-COM-011 inspects them, and
    // every other detector ignores subtype `directive`, so machine-handled
    // text stays out of authored-prose rules.
    if (candidates.some((c) => isDirectiveComment(c, DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES))) {
      tryAdd(
        makeItem("comment", "directive", body, unit.startLine, unit.endLine, {}, "structural"),
      );
      continue;
    }

    const followingLine = nextCodeLine(unit.endLine);
    const blankBetween =
      followingLine !== null &&
      lines.slice(unit.endLine, followingLine - 1).some((line) => line.trim() === "");
    const found = followingLine !== null && !blankBetween ? declarationAfter(followingLine) : null;
    const declaration = found?.info ?? null;
    const declarationLine = found?.line ?? followingLine;
    const isDocForm =
      unit.form === "doc-block" ||
      unit.form === "doc-line" ||
      (language.attachedLineCommentsAreDoc === true && unit.form === "line");
    const isInnerDoc =
      unit.delimiter !== undefined &&
      (language.innerDocLinePrefixes ?? []).includes(unit.delimiter);

    // Inner docs (`//!`, `/*!`) document the file/module by themselves.
    if (unit.attachment !== "trailing" && isInnerDoc) {
      tryAdd(
        makeItem(
          "docstring",
          unit.form,
          body,
          unit.startLine,
          unit.endLine,
          { docConvention: docConventionFor(language, unit.form) },
          "structural",
        ),
      );
      continue;
    }

    if (
      unit.attachment !== "trailing" &&
      isDocForm &&
      declaration !== null &&
      declarationLine !== null
    ) {
      const context: ContentItemContext = {
        declarationKind: declaration.kind,
        isExported: declaration.isExported,
        adjacentCode: adjacentWindow(declarationLine),
        docConvention: docConventionFor(language, unit.form),
      };
      if (declaration.name !== "") context.enclosingSymbol = declaration.name;
      tryAdd(
        makeItem("docstring", unit.form, body, unit.startLine, unit.endLine, context, "structural"),
      );
      continue;
    }

    // File-head doc block before a module-level import/use/package line (code
    // that is not itself a declaration) still documents the module.
    const followingCode = followingLine !== null ? codeLineText(followingLine).trim() : "";
    const isModuleLine =
      /^(?:import|use|package|module|namespace|extern|pub\s+use|pub\s+mod)\b/.test(followingCode);
    if (
      unit.attachment !== "trailing" &&
      isDocForm &&
      followingLine !== null &&
      !blankBetween &&
      !hasCodeBefore(unit.startLine) &&
      isModuleLine
    ) {
      tryAdd(
        makeItem(
          "docstring",
          unit.form,
          body,
          unit.startLine,
          unit.endLine,
          {
            adjacentCode: adjacentWindow(followingLine),
            docConvention: docConventionFor(language, unit.form),
          },
          "structural",
        ),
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

  for (const stringItem of items.strings) {
    const body = stringItem.text.trim();
    if (stringItem.isDocstring === true) {
      if (body === "") continue;
      const declaration = declarationAbove(stringItem.startLine);
      const context: ContentItemContext = {
        docConvention: docConventionFor(language, "docstring-string"),
      };
      if (declaration?.name) {
        context.enclosingSymbol = declaration.name;
        context.declarationKind = declaration.kind;
        context.isExported = declaration.isExported;
      }
      tryAdd(
        makeItem(
          "docstring",
          `${language.id}-docstring`,
          body,
          stringItem.startLine,
          stringItem.endLine,
          context,
          "structural",
        ),
      );
    }

    // Non-docstring strings are context only; no string items are emitted.
  }

  collected.sort((a, b) => a.location.startLine - b.location.startLine);
  return collected;
}
