/**
 * Content Quality session state (proposal section 6): the in-memory suppression set and the
 * reported-findings counter that enforce the per-session budget. Keys live only for the
 * session; `resetContentQualityState` clears both on session start and on compaction, so an
 * identical violation can be reported again afterwards. Pure: no I/O, no Pi imports.
 */

import type { Finding } from "../detect/types.ts";

export interface ContentQualitySessionState {
  suppressedKeys: Set<string>;
  reportedCount: number;
}

/** A fresh, empty session state: nothing suppressed, nothing reported yet. */
export function createContentQualityState(): ContentQualitySessionState {
  return { suppressedKeys: new Set<string>(), reportedCount: 0 };
}

/** Clear every suppression key and the reported counter (session start / compaction). */
export function resetContentQualityState(state: ContentQualitySessionState): void {
  state.suppressedKeys.clear();
  state.reportedCount = 0;
}

function normalizeKeyText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Deterministic suppression key for a finding: a small stable FNV-1a hash (hex) over
 * `ruleId + surface + file + normalized(text ?? (match + "|" + evidence))` (each part
 * normalized before joining), where `text` is
 * the finding's normalized source content when available. Changed source content produces a
 * different key even when two findings share the same flagged phrase, so a still-violating
 * correction (or different content) is reported again while identical content never repeats
 * within the session. Case/whitespace normalization keeps the key stable under cosmetic
 * differences in `match`; without `text`, the key stays sensitive to `match` and `evidence`.
 */
export function suppressionKey(
  finding: Pick<Finding, "ruleId" | "surface" | "file" | "match" | "evidence" | "text">,
): string {
  const content =
    finding.text !== undefined
      ? normalizeKeyText(finding.text)
      : `${normalizeKeyText(finding.match)}|${normalizeKeyText(finding.evidence)}`;
  const material = [finding.ruleId, finding.surface, finding.file, content].join("\n");
  let hash = 2166136261;
  for (let i = 0; i < material.length; i++) {
    hash ^= material.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Remember the keys of findings just reported and advance the session counter by their count. */
export function recordReported(state: ContentQualitySessionState, keys: Iterable<string>): void {
  const list = [...keys];
  for (const key of list) state.suppressedKeys.add(key);
  state.reportedCount += list.length;
}
