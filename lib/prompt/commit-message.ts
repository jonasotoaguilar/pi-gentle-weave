/**
 * Loader and append-once helper for the commit-format prompt asset.
 *
 * The asset (`assets/prompt/commit-message.md`, resolved relative to this
 * module so it works from the installed package and the worktree alike) is
 * appended to `systemPromptOptions.appendSystemPrompt` on every agent start;
 * the base and Gentle Shell system prompt bytes are
 * never touched. Missing options or an unreadable asset fail open.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ASSET_URL = new URL("../../assets/prompt/commit-message.md", import.meta.url);

/** Options carrying the mutable append channel Pi renders as the addendum. */
export interface CommitPromptOptions {
  appendSystemPrompt?: string;
}

/**
 * Read the commit-format prompt asset, trimmed. Returns `null` when the
 * asset cannot be read (missing or malformed), so callers fail open.
 * `readAsset` is injectable for tests.
 */
export function loadCommitMessagePrompt(
  readAsset: () => string = () => readFileSync(fileURLToPath(ASSET_URL), "utf8"),
): string | null {
  try {
    const text = readAsset().trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

/**
 * Append `prompt` (the shipped asset by default) to
 * `options.appendSystemPrompt`, preserving any existing text byte-for-byte.
 * Appending the same prompt twice is a no-op. Returns whether the text
 * changed; missing options or an unreadable/empty prompt fail open
 * (`false`, nothing mutated, never throws).
 */
export function appendCommitMessagePrompt(
  options: CommitPromptOptions | null | undefined,
  prompt: string | null = loadCommitMessagePrompt(),
): boolean {
  try {
    if (options === null || options === undefined || typeof options !== "object") return false;
    if (typeof prompt !== "string" || prompt.trim().length === 0) return false;
    const existing = options.appendSystemPrompt;
    if (existing !== undefined && typeof existing !== "string") return false;
    if (existing !== undefined && existing.trimEnd().endsWith(prompt)) return false;
    if (existing === undefined || existing.length === 0) {
      options.appendSystemPrompt = prompt;
    } else {
      const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
      options.appendSystemPrompt = `${existing}${separator}${prompt}`;
    }
    return true;
  } catch {
    return false;
  }
}
