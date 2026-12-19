/**
 * Launch-prompt path rewriting for isolated child worktrees.
 *
 * A delegation task written by the parent agent often names the parent's own worktree path (or
 * the repository's primary checkout) with an absolute path. The child worker runs in a private
 * isolated worktree, so those absolute mentions would direct its writes back into the parent.
 * Before dispatch, the launch prompt fields are rewritten to the isolated child path; only text
 * fields (`task`, `prompt`, `context`) change, and only complete path tokens are replaced.
 */

import type { LaunchArgs } from "./adapter/types.ts";

/** Launch-argument fields that carry human/model instruction text. */
export const PROMPT_FIELDS = ["task", "prompt", "context"] as const;

export interface PromptPathRewrite {
  /** Parent workspace and repository paths whose mentions must move to the child. */
  readonly fromPaths: readonly (string | null | undefined)[];
  /** The isolated child worktree path. */
  readonly toPath: string;
}

function stripTrailingSlashes(value: string): string {
  let out = value;
  while (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

/** Normalized, de-duplicated source paths that are safe and meaningful to replace. */
export function rewriteSources(rewrite: PromptPathRewrite): string[] {
  const to = stripTrailingSlashes(rewrite.toPath.trim());
  if (to === "" || to === "/") return [];
  const seen = new Set<string>();
  const sources: string[] = [];
  for (const raw of rewrite.fromPaths) {
    if (typeof raw !== "string") continue;
    const from = stripTrailingSlashes(raw.trim());
    if (from === "" || from === "/" || from === to) continue;
    // Never replace a prefix of the target itself (it would corrupt the target path).
    if (to.startsWith(`${from}/`)) continue;
    if (seen.has(from)) continue;
    seen.add(from);
    sources.push(from);
  }
  // Longest first so a parent path nested under another source wins.
  return sources.sort((a, b) => b.length - a.length);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace complete occurrences of the source paths in `text` with the child path. A path token
 * boundary keeps a shorter path from matching inside a longer sibling path.
 */
export function rewritePromptText(text: string, rewrite: PromptPathRewrite): string {
  const to = stripTrailingSlashes(rewrite.toPath.trim());
  let out = text;
  for (const from of rewriteSources(rewrite)) {
    const pattern = new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(from)}(?![A-Za-z0-9._-])`, "g");
    out = out.replace(pattern, () => to);
  }
  return out;
}

/**
 * Rewrite the instruction text fields of one launch entry to the isolated child path. Returns
 * the original entry untouched when nothing changes; unknown and non-prompt fields are preserved.
 */
export function rewriteLaunchPromptPaths(
  entry: LaunchArgs,
  rewrite: PromptPathRewrite,
): LaunchArgs {
  const sources = rewriteSources(rewrite);
  if (sources.length === 0) return entry;
  let next: Record<string, unknown> | null = null;
  for (const field of PROMPT_FIELDS) {
    const value = entry[field];
    if (typeof value !== "string" || value === "") continue;
    const rewritten = rewritePromptText(value, rewrite);
    if (rewritten === value) continue;
    next ??= { ...entry };
    next[field] = rewritten;
  }
  return next ?? entry;
}
