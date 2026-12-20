/**
 * Shared pure types for the Content Quality extraction pipeline (proposal section 4.4):
 * lexical spans produced by the scanner, and the `ContentItem` the classifier hands to
 * later detectors. Line numbers are 1-based; offsets are 0-based character offsets into
 * the scanned text, with end offsets exclusive.
 */

import type { Surface } from "../policy/catalog.ts";

export type Confidence = "structural" | "name" | "none";

export type CommentForm = "line" | "block" | "doc-line" | "doc-block";

export type CommentAttachment = "leading" | "trailing" | "standalone" | "header";

export type StringQuoteKind =
  | "single"
  | "double"
  | "template"
  | "triple-single"
  | "triple-double"
  | "backtick"
  | "raw";

export interface ExtractedSpan {
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
}

export interface ExtractedComment extends ExtractedSpan {
  form: CommentForm;
  attachment: CommentAttachment;
  /** Comment body with decoration (`//`, `#`, leading `*`) stripped. */
  text: string;
  /** The delimiter that opened the comment (`//`, `#`, `/*`, `///`, ...), when known. */
  delimiter?: string;
}

export type AnchorKind =
  | "error"
  | "stderr"
  | "help"
  | "log"
  | "ui"
  | "tool-description"
  | "unknown";

export interface StringAnchor {
  kind: AnchorKind;
  confidence: Confidence;
  /** Specific cue that matched, e.g. `label`, `aria-label`, `toast`, `i18n`. */
  detail?: string;
}

export interface ExtractedString extends ExtractedSpan {
  /** Inner string content (quotes removed; escapes and interpolations kept verbatim). */
  text: string;
  quoteKind: StringQuoteKind;
  multiline: boolean;
  hasInterpolation: boolean;
  anchor: StringAnchor;
  /** True for a Python triple-quoted string at the start of a module/class/function body. */
  isDocstring?: boolean;
}

export interface LexerResult {
  comments: ExtractedComment[];
  strings: ExtractedString[];
}

export interface ContentItemContext {
  enclosingSymbol?: string;
  declarationKind?: string;
  isExported?: boolean;
  anchorKind?: AnchorKind;
  adjacentCode?: string;
  docConvention?: string;
  genre?: string;
  siblingTexts?: string[];
}

export interface ContentItemLocation {
  file: string;
  startLine: number;
  endLine: number;
}

export interface ContentItemChange {
  added: string;
  hunkOldText?: string;
  hunkNewText?: string;
}

export interface ContentItemOrigin {
  toolCallId: string;
  toolName: string;
}

export interface ContentItem {
  surface: Surface;
  subtype: string;
  text: string;
  normalized: string;
  location: ContentItemLocation;
  context: ContentItemContext;
  change: ContentItemChange;
  origin: ContentItemOrigin;
  confidence: Confidence;
}
