/**
 * Detector contracts (proposal section 5): a `Finding` is the evidence a detector hands to
 * the feedback composer, and `DetectContext` is everything a detector may read. Detectors are
 * pure and synchronous — file existence and reading arrive through callbacks, never disk I/O.
 *
 * `match` is the literal matched snippet/token (or a short quote); `evidence` is one short
 * factual fragment. Both are non-empty for every finding: the composer renders the catalog
 * message templates with `{match}`, `{evidence}` and `{fix}`.
 */

import type { ChangedHunk } from "../extract/changes.ts";
import type { ContentItem } from "../extract/types.ts";
import type { Surface } from "../policy/catalog.ts";
import type { ContentQualityProfile } from "../policy/profile.ts";

export interface Finding {
  ruleId: string;
  surface: Surface;
  file: string;
  startLine: number;
  endLine: number;
  /** The literal matched snippet/token (or short quote). Non-empty. */
  match: string;
  /** One short factual fragment explaining the hit. Non-empty. */
  evidence: string;
  /** Stable per-item id when the finding comes from a content item. */
  itemId?: string;
  /**
   * Normalized source text of the content item this finding came from, when available.
   * Session suppression keys on this so different content that merely shares the flagged
   * phrase is not silently suppressed as identical.
   */
  text?: string;
}

export interface DetectContext {
  items: ContentItem[];
  hunks: ChangedHunk[];
  profile: ContentQualityProfile;
  fileExists(path: string): boolean;
  readFile?(path: string): string | null;
  /** Other project docs available for cross-doc duplicate checks; absent means abstain. */
  otherDocs?: readonly { file: string; text: string }[];
}

export interface Detector {
  ruleId: string;
  detect(ctx: DetectContext): Finding[];
}
