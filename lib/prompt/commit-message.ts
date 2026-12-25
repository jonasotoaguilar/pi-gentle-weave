/**
 * Loader and placement helpers for the commit-format prompt reminder.
 *
 * The asset (`assets/prompt/commit-message.md`, resolved relative to this
 * module so it works from the installed package and the worktree alike) is
 * delivered as one hidden custom message at the end of the first request of
 * a session, so it lands last regardless of extension load order and no
 * system prompt is mutated. Pi appends the saved copy only when the turn
 * ends, after the assistant reply, so the reminder records the message it
 * followed and its own timestamp (`details: { after, at }`);
 * `placeCommitMessageReminders` moves the saved copy back there on later
 * requests, keeping the provider prompt prefix append-only. Pure aside from
 * the asset read.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ASSET_URL = new URL("../../assets/prompt/commit-message.md", import.meta.url);

/** The `customType` of the hidden commit-format reminder message. */
export const COMMIT_MESSAGE_REMINDER_TYPE = "pi-gentle-weave.commit-message";

/** The `customType` of the durable entry marking a session as already reminded. */
export const COMMIT_MESSAGE_MARKER_TYPE = "pi-gentle-weave.commit-message-sent";

/** The message fields placement reads; real transcript messages carry more. */
export interface CommitReminderMessage {
  role?: unknown;
  customType?: unknown;
  content?: unknown;
  display?: boolean;
  details?: unknown;
  timestamp?: unknown;
  [key: string]: unknown;
}

/** The hidden reminder message this module creates. */
export interface CommitMessageReminder extends CommitReminderMessage {
  role: "custom";
  customType: string;
  content: string;
  display: false;
  details: { after: string; at: number };
  timestamp: number;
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

/** A message's position key: stable across requests, since Pi never rewrites a stored message. */
export function requestMessagePosition(message: CommitReminderMessage | undefined): string {
  return message === undefined
    ? ""
    : `${String(message.role)}|${String(message.customType ?? "")}|${String(message.timestamp ?? "")}`;
}

/** Create the hidden reminder that followed `afterMessage` at time `at`. */
export function createCommitMessageReminder(
  content: string,
  afterMessage: CommitReminderMessage | undefined,
  at: number = Date.now(),
): CommitMessageReminder {
  return {
    role: "custom",
    customType: COMMIT_MESSAGE_REMINDER_TYPE,
    content,
    display: false,
    details: { after: requestMessagePosition(afterMessage), at },
    timestamp: at,
  };
}

/** Whether the transcript already carries the commit-format reminder. */
export function hasCommitMessageReminder(messages: readonly CommitReminderMessage[]): boolean {
  return messages.some(
    (message) => message?.role === "custom" && message.customType === COMMIT_MESSAGE_REMINDER_TYPE,
  );
}

/** Whether persisted session entries carry the reminder-sent marker. */
export function hasCommitMessageMarker(entries: readonly unknown[] | undefined): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const record = entry as { type?: unknown; customType?: unknown };
    return record.type === "custom" && record.customType === COMMIT_MESSAGE_MARKER_TYPE;
  });
}

function recordedPlacement(
  message: CommitReminderMessage,
): { after: string; at: number } | undefined {
  if (message.role !== "custom" || message.customType !== COMMIT_MESSAGE_REMINDER_TYPE) {
    return undefined;
  }
  const details = message.details as { after?: unknown; at?: unknown } | undefined;
  return typeof details?.after === "string" && typeof details.at === "number"
    ? { after: details.after, at: details.at }
    : undefined;
}

/**
 * Move a saved commit-format reminder back to right after the message its
 * request followed, with that request's timestamp, so consecutive requests
 * stay append-only. Returns `undefined` when nothing moved. A reminder whose
 * predecessor is gone (compacted away) or that carries no placement (saved
 * by an earlier version) stays put. The input array is never mutated.
 */
export function placeCommitMessageReminders<T extends CommitReminderMessage>(
  messages: readonly T[],
): T[] | undefined {
  let list: T[] | undefined;
  const current = () => list ?? messages;
  for (let index = 0; index < current().length; index++) {
    const message = current()[index] as T;
    const where = recordedPlacement(message);
    if (where === undefined) continue;
    let target = index - 1;
    while (target >= 0 && requestMessagePosition(current()[target] as T) !== where.after) {
      target--;
    }
    if (target < 0 || (target === index - 1 && message.timestamp === where.at)) continue;
    list ??= [...messages];
    list.splice(index, 1);
    list.splice(target + 1, 0, { ...message, timestamp: where.at });
  }
  return list;
}
