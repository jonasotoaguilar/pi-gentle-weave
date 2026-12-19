/**
 * The ONE ODD task-counter string shared by every panel.
 *
 * `done/total` for a readable document, including `0/0` when it has no
 * recognizable tasks, and `unknown` only for a synthetic unavailable
 * progress (unreadable files never reach the parser) — never a fabricated
 * count. Callers go through the content helper so no panel re-implements
 * the parse-to-counter mapping.
 */

import type { OddProgressResult } from "./parse.ts";
import { parseOddDocument } from "./parse.ts";

export const UNKNOWN_ODD_TASK_COUNTER = "unknown";

/** Canonical counter string for a parsed progress: `done/total`, or `unknown` when unavailable. */
export function formatOddTaskCounter(progress: OddProgressResult): string {
  return progress === "unavailable"
    ? UNKNOWN_ODD_TASK_COUNTER
    : `${progress.done}/${progress.total}`;
}

/** Canonical counter string for markdown content, parsed with the shared ODD parser. */
export function oddTaskCounterForContent(content: string): string {
  return formatOddTaskCounter(parseOddDocument(content).progress);
}
