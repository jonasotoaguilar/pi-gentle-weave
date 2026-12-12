/**
 * Routed session files (PRD 4.1, 4.2).
 *
 * A session switch adopts an existing Pi session file, so routing a conversation to a workspace
 * needs a file whose header already carries the workspace cwd. Only the header line is written;
 * Pi appends its own entries to the same file once it adopts it. The file is created exclusively,
 * and no other session file, including the parent, is read or modified.
 */

import { mkdir, unlink, writeFile } from "node:fs/promises";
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
 * Write the one-line session file a session switch adopts: header only, workspace cwd, and the
 * parent session when one was given.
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

  await mkdir(input.sessionDir, { recursive: true });
  const file = join(input.sessionDir, sessionFileName(timestamp, sessionId));
  try {
    await writeFile(file, `${JSON.stringify(header)}\n`, { flag: "wx" });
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
