/**
 * Routed session files (PRD 4.1, 4.2).
 *
 * A session switch adopts an existing Pi session file, so routing a conversation to a workspace
 * needs a file whose header already carries the workspace cwd. The header is written with the
 * parent's entries copied after it, like Pi's own fork, so the conversation keeps its history; Pi
 * appends its own entries once it adopts the file. The file is created exclusively and the parent
 * is only read, never modified.
 */

import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { newId } from "../ids.ts";
import { type Clock, systemClock } from "../types.ts";
import { canonicalPath } from "./paths.ts";

/** Header line Pi reads when it adopts a session file. */
export interface RoutedSessionHeader {
  type: "session";
  version: 3;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
}

export interface WriteRoutedSessionFileInput {
  /** Directory that receives the file, created recursively when it is missing. */
  sessionDir: string;
  /** Workspace the session will run in; must be an absolute path. */
  workspacePath: string;
  /** Session file the routed session continues from; never read or modified. */
  parentSessionFile?: string | null;
  /** Copy the parent's entries after the header (a moved conversation); default is a fresh one. */
  carryHistory?: boolean;
  clock?: Clock;
  /** Session id factory; defaults to a random UUID. */
  newId?: () => string;
}

export interface RoutedSessionFile {
  sessionId: string;
  /** Absolute path of the file Pi adopts. */
  file: string;
  header: RoutedSessionHeader;
}

/** Pi's file name: the ISO timestamp with `:` and `.` replaced by `-`, then the session id. */
function sessionFileName(timestamp: string, sessionId: string): string {
  return `${timestamp.replaceAll(":", "-").replaceAll(".", "-")}_${sessionId}.jsonl`;
}

/**
 * The entry lines of a version 3 parent session, or none when it cannot be read or is another
 * format: a parent that cannot be carried over never blocks the route.
 */
async function parentEntries(parentSession: string | null): Promise<string[]> {
  if (parentSession === null) return [];
  let text: string;
  try {
    text = await readFile(parentSession, "utf8");
  } catch {
    return [];
  }
  const [first, ...rest] = text.split("\n");
  try {
    const parent = JSON.parse(first ?? "") as { type?: unknown; version?: unknown };
    if (parent.type !== "session" || parent.version !== 3) return [];
  } catch {
    return [];
  }
  return rest.filter((line) => line.trim() !== "");
}

/**
 * Write the session file a session switch adopts: header with the workspace cwd and the parent
 * session when one was given, followed by the parent's entries.
 */
export async function writeRoutedSessionFile(
  input: WriteRoutedSessionFileInput,
): Promise<RoutedSessionFile> {
  if (!isAbsolute(input.workspacePath)) {
    throw new Error(`workspacePath must be an absolute path: ${input.workspacePath}`);
  }

  const clock = input.clock ?? systemClock;
  const sessionId = (input.newId ?? newId)();
  const timestamp = new Date(clock.now()).toISOString();
  const cwd = await canonicalPath(input.workspacePath);
  const parentSession =
    typeof input.parentSessionFile === "string" && input.parentSessionFile !== ""
      ? input.parentSessionFile
      : null;
  const header: RoutedSessionHeader = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp,
    cwd,
    ...(parentSession === null ? {} : { parentSession }),
  };

  const entries = input.carryHistory === true ? await parentEntries(parentSession) : [];
  const content = [JSON.stringify(header), ...entries].join("\n");

  await mkdir(input.sessionDir, { recursive: true });
  const file = join(input.sessionDir, sessionFileName(timestamp, sessionId));
  try {
    await writeFile(file, `${content}\n`, { flag: "wx" });
  } catch (error) {
    // The exclusive create never replaces an existing file, so only a partial file this call
    // created is removed; an existing path is left untouched.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      await unlink(file).catch(() => undefined);
    }
    throw error;
  }

  return { sessionId, file, header };
}
