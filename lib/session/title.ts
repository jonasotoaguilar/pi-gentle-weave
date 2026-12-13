/**
 * Display title of a conversation read from its Pi session file.
 *
 * The registry stores no name for a routed conversation, so the panel would list every one of them
 * as unnamed. Pi's own session list names a conversation after its `session_info` name or, without
 * one, its first user message; this reads the same two facts from the head of the file. The text
 * pi-workspaces itself injects as a notice is never a title.
 */

import { closeSync, openSync, readSync } from "node:fs";

const READ_BYTES = 256 * 1024;
const MAX_TITLE = 60;

function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part !== null &&
      typeof part === "object" &&
      typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join(" ");
}

function isNotice(text: string): boolean {
  return /^(warning: )?pi-workspaces:/i.test(text);
}

/** The latest `session_info` name, else the first user message, else null; never throws. */
export function sessionTitle(file: string | null): string | null {
  if (file === null) return null;
  let text: string;
  try {
    const fd = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(READ_BYTES);
      const read = readSync(fd, buffer, 0, READ_BYTES, 0);
      text = buffer.subarray(0, read).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  let named: string | null = null;
  let first: string | null = null;
  // The last line may be cut by the read limit; a line that does not parse is skipped.
  for (const line of text.split("\n")) {
    let entry: { type?: unknown; name?: unknown; message?: { role?: unknown; content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "session_info") {
      named = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : null;
    } else if (first === null && entry.type === "message" && entry.message?.role === "user") {
      const candidate = userText(entry.message.content).replace(/\s+/g, " ").trim();
      if (candidate !== "" && !isNotice(candidate)) first = candidate;
    }
  }
  if (named !== null) return named;
  if (first === null) return null;
  return first.length > MAX_TITLE ? `${first.slice(0, MAX_TITLE - 1)}…` : first;
}
