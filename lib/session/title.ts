/**
 * Display title and lifecycle facts read from a Pi session file.
 *
 * The registry stores no name for a routed conversation, so the panel would list every one of them
 * as unnamed. Pi's own session list names a conversation after its `session_info` name or, without
 * one, its first user message; this reads the same two facts by scanning the whole file. The text
 * pi-workspaces itself injects as a notice is never a title.
 *
 * A session that never started (header only, or only notices) has neither a name nor a user
 * message; it is not a conversation and is never registered or listed. Activity comes from the
 * entry timestamps Pi writes into the JSONL, with the header timestamp and file modification time
 * as fallbacks, never from when the registry happened to import the file.
 */

import { closeSync, openSync, readSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

const READ_BYTES = 64 * 1024;
const MAX_TITLE = 60;
const MAX_CACHE_ENTRIES = 512;

export interface SessionFileFacts {
  /** Latest `session_info` name, or null when the session was never named. */
  name: string | null;
  /** Display title: name, else first user message, else null. */
  title: string | null;
  /** True once the session has a name or a non-notice user message. */
  started: boolean;
  /** Latest entry timestamp in milliseconds, falling back to the header time or mtime. */
  lastActivityAt: number;
}

interface ParsedScan {
  named: string | null;
  first: string | null;
  hasUserMessage: boolean;
  latestTimestamp: number;
}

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

function timestampNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function truncateTitle(text: string): string {
  return text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 1)}…` : text;
}

function scanLine(line: string, into: ParsedScan): void {
  if (line.trim() === "") return;
  let entry: {
    type?: unknown;
    name?: unknown;
    timestamp?: unknown;
    message?: { role?: unknown; content?: unknown; timestamp?: unknown };
  };
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  const at = timestampNumber(entry.timestamp) ?? timestampNumber(entry.message?.timestamp);
  if (at !== null) into.latestTimestamp = Math.max(into.latestTimestamp, at);
  if (entry.type === "session_info") {
    into.named =
      typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : null;
  } else if (entry.type === "message" && entry.message?.role === "user") {
    const candidate = userText(entry.message.content).replace(/\s+/g, " ").trim();
    if (candidate !== "" && !isNotice(candidate)) {
      into.hasUserMessage = true;
      if (into.first === null) into.first = candidate;
    }
  }
}

/**
 * Feeds decoded text chunk by chunk, reassembling lines split across chunk boundaries, so a whole
 * session file is scanned without ever buffering it (only the current line's fragments are held).
 */
function createLineScanner(into: ParsedScan): { feed(text: string): void; finish(): void } {
  let fragments: string[] = [];
  return {
    feed(text: string): void {
      let start = 0;
      for (;;) {
        const newline = text.indexOf("\n", start);
        if (newline === -1) {
          if (start < text.length) fragments.push(text.slice(start));
          return;
        }
        const piece = text.slice(start, newline);
        const line = fragments.length === 0 ? piece : [...fragments, piece].join("");
        fragments = [];
        scanLine(line, into);
        start = newline + 1;
      }
    },
    finish(): void {
      if (fragments.length > 0) {
        scanLine(fragments.join(""), into);
        fragments = [];
      }
    },
  };
}

function titleOf(scan: ParsedScan): string | null {
  if (scan.named !== null) return scan.named;
  if (scan.first === null) return null;
  return truncateTitle(scan.first);
}

/** The latest `session_info` name, else the first user message, else null; never throws. */
export function sessionTitle(file: string | null): string | null {
  if (file === null) return null;
  const scan: ParsedScan = {
    named: null,
    first: null,
    hasUserMessage: false,
    latestTimestamp: 0,
  };
  try {
    const fd = openSync(file, "r");
    try {
      const scanner = createLineScanner(scan);
      const decoder = new StringDecoder("utf8");
      const buffer = Buffer.alloc(READ_BYTES);
      for (;;) {
        const read = readSync(fd, buffer, 0, READ_BYTES, null);
        if (read === 0) break;
        scanner.feed(decoder.write(buffer.subarray(0, read)));
      }
      scanner.feed(decoder.end());
      scanner.finish();
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  return titleOf(scan);
}

const factsCache = new Map<string, { stamp: string; facts: SessionFileFacts }>();

function rememberFacts(file: string, stamp: string, facts: SessionFileFacts): void {
  if (factsCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = factsCache.keys().next().value;
    if (oldest !== undefined) factsCache.delete(oldest);
  }
  factsCache.set(file, { stamp, facts });
}

/**
 * Facts of one Pi session file: whether it started, its display title and its real last activity.
 * Scans the whole file sequentially in bounded chunks — real sessions carry large context entries
 * before the first user turn and renames or fresh timestamps anywhere, so head/tail windows miss
 * live conversations. Cached by path plus size and mtime so repeated panel loads are free.
 * Returns null when the path is null or the file cannot be read.
 */
export async function readSessionFacts(file: string | null): Promise<SessionFileFacts | null> {
  if (file === null) return null;
  let size: number;
  let mtimeMs: number;
  try {
    const info = await stat(file);
    if (!info.isFile()) return null;
    size = info.size;
    mtimeMs = info.mtimeMs;
  } catch {
    return null;
  }
  const stamp = `${mtimeMs}:${size}`;
  const cached = factsCache.get(file);
  if (cached !== undefined && cached.stamp === stamp) return cached.facts;

  const scan: ParsedScan = {
    named: null,
    first: null,
    hasUserMessage: false,
    latestTimestamp: 0,
  };
  try {
    const handle = await open(file, "r");
    try {
      const scanner = createLineScanner(scan);
      const decoder = new StringDecoder("utf8");
      const buffer = Buffer.alloc(Math.min(READ_BYTES, Math.max(1, size)));
      let position = 0;
      while (position < size) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        scanner.feed(decoder.write(buffer.subarray(0, bytesRead)));
      }
      scanner.feed(decoder.end());
      scanner.finish();
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
  const facts: SessionFileFacts = {
    name: scan.named,
    title: titleOf(scan),
    started: scan.named !== null || scan.hasUserMessage,
    lastActivityAt: scan.latestTimestamp > 0 ? scan.latestTimestamp : Math.round(mtimeMs),
  };
  rememberFacts(file, stamp, facts);
  return facts;
}
