/**
 * Debug log (PRD 12): opt-in, bounded, rotating and payload-free.
 *
 * The log is a single append-only line format under the durable state directory. It records
 * timings, statuses and paths of lifecycle operations and never file contents, credentials, hook
 * command or payload bodies, or diffs: only the documented fields are accepted, every value is
 * collapsed to one line and truncated, and a single line can never exceed the size cap. A write
 * failure is swallowed, because diagnostics must never fail the operation being diagnosed.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Clock, systemClock } from "../types.ts";

/** File name of the current debug log inside the state directory. */
export const DEBUG_LOG_FILE = "debug.log";

/** File name of the one rotated generation kept next to the current log. */
export const DEBUG_LOG_ROTATED_FILE = "debug.log.1";

/** Hard cap of each debug log file; the current log rotates instead of growing past it. */
export const DEBUG_LOG_MAX_BYTES = 64 * 1024;

/** Longest value recorded for one field; anything longer is truncated. */
export const DEBUG_LOG_MAX_VALUE_CHARS = 200;

/** Lifecycle events the debug log records. */
export const DEBUG_EVENTS = ["create", "relocate", "pending-move", "remove", "restore"] as const;

export type DebugEvent = (typeof DEBUG_EVENTS)[number];

/**
 * Fields a debug line may carry, in the order they are rendered. Identifiers, paths, branch,
 * status and timing only: no file contents, diffs, hook commands or payload bodies.
 */
export const DEBUG_FIELDS = [
  "workspace",
  "repository",
  "kind",
  "path",
  "fromPath",
  "toPath",
  "branch",
  "outcome",
  "durationMs",
  "reason",
] as const;

export type DebugFieldName = (typeof DEBUG_FIELDS)[number];

export type DebugFieldValue = string | number | boolean | null;

export type DebugFields = Partial<Record<DebugFieldName, DebugFieldValue>>;

export interface DebugLog {
  readonly enabled: boolean;
  /** Absolute path of the current log file. */
  readonly path: string;
  /** Append one event; a no-op when the log is disabled. */
  log(event: DebugEvent, fields?: DebugFields): void;
}

export interface DebugLogOptions {
  /** Durable state directory holding the registry and lock files. */
  stateDir: string;
  /** Opt-in switch; `false` writes nothing and touches no file. */
  enabled: boolean;
  clock?: Clock;
}

/** Create the debug log of one state directory. Disabled means no I/O at all. */
export function createDebugLog(options: DebugLogOptions): DebugLog {
  const path = join(options.stateDir, DEBUG_LOG_FILE);
  const clock = options.clock ?? systemClock;
  if (!options.enabled) {
    return { enabled: false, path, log: () => undefined };
  }
  return {
    enabled: true,
    path,
    log(event, fields = {}) {
      try {
        appendBounded(options.stateDir, renderLine(clock.now(), event, fields));
      } catch {
        // A diagnostic sink never fails the operation it is instrumenting.
      }
    },
  };
}

function renderLine(at: number, event: DebugEvent, fields: DebugFields): string {
  const parts = [new Date(at).toISOString(), event];
  for (const name of DEBUG_FIELDS) {
    const value = fields[name];
    if (value === undefined || value === null) continue;
    parts.push(`${name}=${formatValue(value)}`);
  }
  const line = `${parts.join(" ")}\n`;
  if (Buffer.byteLength(line) <= DEBUG_LOG_MAX_BYTES) return line;
  return `${parts.join(" ").slice(0, DEBUG_LOG_MAX_BYTES - 1)}\n`;
}

function formatValue(value: DebugFieldValue): string {
  const text = typeof value === "string" ? value : String(value);
  const single = singleLine(text);
  return single.length > DEBUG_LOG_MAX_VALUE_CHARS
    ? single.slice(0, DEBUG_LOG_MAX_VALUE_CHARS)
    : single;
}

/** Collapse a value to one line: every control character becomes a space. */
function singleLine(text: string): string {
  let collapsed = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    collapsed += code < 0x20 || code === 0x7f ? " " : character;
  }
  return collapsed.trim();
}

function appendBounded(stateDir: string, line: string): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, DEBUG_LOG_FILE);
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  if (size + Buffer.byteLength(line) > DEBUG_LOG_MAX_BYTES) {
    renameSync(path, join(stateDir, DEBUG_LOG_ROTATED_FILE));
  }
  appendFileSync(path, line);
}
