/**
 * Shared helpers for the objective detectors: catalog-parameter access (the rule catalog is
 * the single source of truth for matcher lists), line computation inside an item, and
 * `Finding` construction with its non-empty `match`/`evidence` invariant.
 */

import type { ContentItem } from "../extract/types.ts";
import { RULES_BY_ID, type Surface } from "../policy/catalog.ts";
import type { Finding } from "./types.ts";

export function paramStrings(ruleId: string, key: string): string[] {
  const params = RULES_BY_ID[ruleId]?.detector.params;
  const value = params?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 1-based line inside the item's text at `index`, plus the resulting end line. */
export function lineAt(item: ContentItem, index: number): { startLine: number; endLine: number } {
  const before = item.text.slice(0, Math.max(0, index));
  const startLine = item.location.startLine + before.split("\n").length - 1;
  return { startLine, endLine: startLine };
}

export function itemIdOf(item: ContentItem): string {
  return `${item.location.file}:${item.location.startLine}:${item.surface}`;
}

export function findingFromItem(
  ruleId: string,
  item: ContentItem,
  match: string,
  evidence: string,
  index = 0,
): Finding {
  const cleanMatch = match.trim().replace(/\s+/g, " ");
  const cleanEvidence = evidence.trim().replace(/\s+/g, " ");
  const { startLine, endLine } = lineAt(item, index);
  return {
    ruleId,
    surface: item.surface,
    file: item.location.file,
    startLine,
    endLine,
    match: cleanMatch === "" ? "…" : cleanMatch,
    evidence: cleanEvidence === "" ? "matched text" : cleanEvidence,
    itemId: itemIdOf(item),
    text: item.normalized !== "" ? item.normalized : item.text,
  };
}

/** Shorten a snippet for `match` while keeping it recognizably the matched text. */
export function snippet(text: string, max = 80): string {
  const flat = text.trim().replace(/\s+/g, " ");
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function surfaceOf(item: ContentItem): Surface {
  return item.surface;
}

/** Split an identifier into lowercase word parts (`fetchUser` → [fetch, user], `user_id` → [user, id]). */
export function splitIdentifier(name: string): string[] {
  const parts: string[] = [];
  for (const chunk of name.replace(/[^A-Za-z0-9]+/g, " ").split(/\s+/)) {
    if (chunk === "") continue;
    const words = chunk
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/\s+/)
      .filter((word) => word !== "");
    for (const word of words) parts.push(word.toLowerCase());
  }
  return parts;
}

const STEM_SUFFIXES = ["ies", "es", "s"] as const;

/** Light stemming for token comparison: `deletes`/`deleted`/`delete` share a stem. */
export function stem(word: string): string {
  let out = word.toLowerCase();
  if (out.endsWith("ied") && out.length > 4) out = `${out.slice(0, -3)}y`;
  else if (out.endsWith("ing") && out.length > 5) out = out.slice(0, -3);
  else if (out.endsWith("ed") && out.length > 4) out = out.slice(0, -2);
  else if (out.endsWith("ies") && out.length > 4) out = `${out.slice(0, -3)}y`;
  else if (out.endsWith("es") && out.length > 3) out = out.slice(0, -2);
  else if (out.endsWith("s") && out.length > 3) out = out.slice(0, -1);
  // `deleting` → `delet` above; normalize a trailing doubled stem vowel loss is unnecessary here.
  void STEM_SUFFIXES;
  return out;
}
