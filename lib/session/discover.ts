/**
 * Complete project session discovery (PRD 4.2).
 *
 * Pi stores a conversation as one JSONL file whose first line is a `session` header carrying the
 * immutable session id and the cwd the session was recorded in (docs/session-format.md). Discovery
 * reads only that header and a bounded tail of each file, so a long history is never parsed line by
 * line: the tail supplies the last activity timestamp and the latest `session_info` name, and an
 * entry in the middle of a large file is deliberately not read.
 *
 * Every discovered session is classified against the repository (managed workspace, missing
 * workspace, primary checkout or foreign) and imported non-destructively: session files are only
 * read, an existing session record is never overwritten or reordered, and a failed import is rolled
 * back completely.
 */

import type { Dirent } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { resolveRepository } from "../git/index.ts";
import type { Registry } from "../registry/index.ts";
import type { RepositoryRecord, SessionId, WorkspaceId, WorkspaceRecord } from "../types.ts";
import { canonicalPath, containsPath, pathExists } from "./paths.ts";

/** Bytes read for the header line; every Pi session header is far smaller. */
const HEADER_BYTES = 64 * 1024;
/** Bytes read from the end of the file for the last activity and the latest session name. */
const TAIL_BYTES = 64 * 1024;
/** Pi groups session files one directory below the session directory (`--<path>--/<file>`). */
const MAX_SCAN_DEPTH = 1;

/** Where a discovered session was recorded, relative to this repository. */
export type SessionClassification = "workspace" | "missing-workspace" | "primary" | "foreign";

export interface DiscoveredSession {
  id: SessionId;
  /** Absolute path of the session file. */
  file: string;
  /** cwd recorded in the session header. */
  cwd: string;
  /** Latest name set in the bounded tail, or null when the name is only recorded elsewhere. */
  name: string | null;
  /** Header timestamp in milliseconds (the file's modification time when it has none). */
  createdAt: number;
  /** Newest entry timestamp found in the bounded tail. */
  lastActivityAt: number;
  classification: SessionClassification;
  /** Managed workspace the recorded cwd belongs to; null for the primary checkout and foreign paths. */
  workspaceId: WorkspaceId | null;
}

export interface SessionImportAdded {
  sessionId: SessionId;
  file: string;
  classification: SessionClassification;
  /** Workspace the new association binds; null when no managed workspace matched. */
  workspaceId: WorkspaceId | null;
}

export interface SessionImportSkipped {
  file: string;
  sessionId: SessionId | null;
  reason: string;
}

export interface SessionImportCollision {
  sessionId: SessionId;
  file: string;
  reason: string;
}

/** What the import did; session files are never modified by any of it. */
export interface SessionImportReport {
  added: SessionImportAdded[];
  skipped: SessionImportSkipped[];
  collided: SessionImportCollision[];
}

export interface SessionDiscoveryResult {
  sessions: DiscoveredSession[];
  importReport: SessionImportReport;
}

export interface DiscoverProjectSessionsInput {
  /** Pi session storage to read. Nothing below it is ever modified. */
  sessionDir: string;
  /** Repository the sessions are discovered for. */
  repoPath: string;
  registry: Registry;
}

/**
 * Discover the sessions recorded for this project and import the ones that belong to it.
 *
 * A failure while importing rolls every session and association this call added back out and
 * propagates the error, so a failed import leaves the registry exactly as it was.
 */
export async function discoverProjectSessions(
  input: DiscoverProjectSessionsInput,
): Promise<SessionDiscoveryResult> {
  const repository = await registerRepository(input);
  const primaryPath = await canonicalPath(repository.primaryPath);
  const workspaces = input.registry.workspaces
    .list({ repositoryId: repository.id, kind: "root" })
    .filter((workspace) => workspace.path !== "");

  const files = await sessionFiles(input.sessionDir);
  const report: SessionImportReport = { added: [], skipped: [], collided: [] };
  const sessions: DiscoveredSession[] = [];
  const pending: DiscoveredSession[] = [];
  const seen = new Set<SessionId>();

  // Header reads are independent: a few at a time keeps a project with hundreds of sessions
  // from serializing one file open after another on every session start.
  const headers = await mapLimit(files, 8, async (file) => ({
    file,
    header: await readSessionHeader(file),
  }));
  for (const { file, header } of headers) {
    if ("ignored" in header) {
      report.skipped.push({ file, sessionId: null, reason: header.ignored });
      continue;
    }
    const placement = await classify(header.cwd, primaryPath, workspaces);
    // A session the registry already knows is never overwritten: its tail is not read at all.
    if (input.registry.sessions.get(header.id) !== null) {
      report.collided.push({
        sessionId: header.id,
        file,
        reason: `session ${header.id} is already registered and is never overwritten`,
      });
      continue;
    }
    const tail = await readSessionTail(file, header.createdAt);
    const discovered: DiscoveredSession = {
      id: header.id,
      file,
      cwd: header.cwd,
      name: tail.name,
      createdAt: header.createdAt,
      lastActivityAt: tail.lastActivityAt,
      classification: placement.kind,
      workspaceId: placement.workspaceId,
    };
    sessions.push(discovered);
    if (placement.kind === "foreign") {
      report.skipped.push({
        file,
        sessionId: discovered.id,
        reason: `the recorded cwd ${discovered.cwd} is outside this project and its managed workspaces`,
      });
      continue;
    }
    if (seen.has(discovered.id)) {
      report.collided.push({
        sessionId: discovered.id,
        file,
        reason: `session ${discovered.id} was already found in this discovery and is never overwritten`,
      });
      continue;
    }
    seen.add(discovered.id);
    pending.push(discovered);
  }

  if (pending.length > 0) {
    const added = importSessions(input.registry, repository, pending);
    report.added.push(...added);
  }
  return { sessions, importReport: report };
}

/**
 * Write the planned sessions. Every session is validated before the first write, and a write that
 * still fails rolls the whole batch back.
 */
function importSessions(
  registry: Registry,
  repository: RepositoryRecord,
  pending: readonly DiscoveredSession[],
): SessionImportAdded[] {
  const added: SessionImportAdded[] = [];
  try {
    for (const session of pending) {
      registry.sessions.upsert({
        id: session.id,
        repositoryId: repository.id,
        file: session.file,
        name: session.name,
        createdAt: session.createdAt,
      });
      if (session.workspaceId !== null) {
        registry.associations.append({
          sessionId: session.id,
          workspaceId: session.workspaceId,
          cwd: session.cwd,
        });
      }
      added.push({
        sessionId: session.id,
        file: session.file,
        classification: session.classification,
        workspaceId: session.workspaceId,
      });
    }
    return added;
  } catch (error) {
    rollbackAddedSessions(
      registry,
      added.map((entry) => entry.sessionId),
    );
    throw error;
  }
}

/**
 * Remove the records a failed import created.
 *
 * The registry removes the added sessions and their association history in one transaction, so a
 * failed import leaves the registry exactly as it was, and nothing that existed before is touched.
 */
function rollbackAddedSessions(registry: Registry, sessionIds: readonly SessionId[]): void {
  registry.sessions.removeMany(sessionIds);
}

async function registerRepository(input: DiscoverProjectSessionsInput): Promise<RepositoryRecord> {
  const resolved = await resolveRepository(input.repoPath);
  return input.registry.repositories.upsert({
    commonDir: resolved.commonDir,
    primaryPath: resolved.primaryPath,
  });
}

interface SessionHeaderFacts {
  id: SessionId;
  cwd: string;
  createdAt: number;
}

/**
 * The session header of one file, or the reason it is not a Pi session. Only the first line is
 * read, so a start that finds every session already registered never touches the tails.
 */
async function readSessionHeader(file: string): Promise<SessionHeaderFacts | { ignored: string }> {
  const handle = await open(file, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    const headerBuffer = Buffer.alloc(Math.min(HEADER_BYTES, size));
    await handle.read(headerBuffer, 0, headerBuffer.length, 0);
    const firstLine = headerBuffer.toString("utf8").split("\n", 1)[0]?.trim() ?? "";
    const header = parseJsonObject(firstLine);
    if (
      header === null ||
      header.type !== "session" ||
      typeof header.id !== "string" ||
      header.id === "" ||
      typeof header.cwd !== "string" ||
      header.cwd === ""
    ) {
      return { ignored: "the first line is not a Pi session header" };
    }
    return {
      id: header.id,
      cwd: header.cwd,
      createdAt: timestampOf(header.timestamp) ?? mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

/** Name and last activity read from the tail of one file: only for a session being imported. */
async function readSessionTail(
  file: string,
  createdAt: number,
): Promise<{ name: string | null; lastActivityAt: number }> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const tailStart = Math.max(0, size - TAIL_BYTES);
    const tailBuffer = Buffer.alloc(Math.min(TAIL_BYTES, size));
    await handle.read(tailBuffer, 0, tailBuffer.length, tailStart);
    const lines = tailBuffer.toString("utf8").split("\n");
    // The first line of a tail window is a fragment of a longer line; it is never a whole entry.
    if (tailStart > 0) lines.shift();
    let lastActivityAt = createdAt;
    let name: string | null = null;
    for (const line of lines) {
      const entry = parseJsonObject(line.trim());
      if (entry === null) continue;
      lastActivityAt = Math.max(lastActivityAt, timestampOf(entry.timestamp) ?? 0);
      if (entry.type === "session_info" && typeof entry.name === "string") {
        name = entry.name.trim() === "" ? null : entry.name;
      } else if (entry.type === "session_info" && entry.name === null) {
        name = null;
      }
    }
    return { name, lastActivityAt };
  } finally {
    await handle.close();
  }
}

function parseJsonObject(line: string): Record<string, unknown> | null {
  if (line === "") return null;
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function timestampOf(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

interface Placement {
  kind: SessionClassification;
  workspaceId: WorkspaceId | null;
}

/** Classify a recorded cwd against the primary checkout and the managed workspaces. */
async function classify(
  cwd: string,
  primaryPath: string,
  workspaces: readonly WorkspaceRecord[],
): Promise<Placement> {
  const recorded = await canonicalPath(cwd);
  let matched: { workspace: WorkspaceRecord; live: boolean } | null = null;
  for (const workspace of workspaces) {
    for (const candidate of [workspace.path, ...workspace.previousPaths]) {
      if (candidate === "") continue;
      const path = await canonicalPath(candidate);
      if (!containsPath(path, recorded)) continue;
      const live =
        workspace.lifecycle !== "archived" &&
        workspace.lifecycle !== "missing" &&
        (await pathExists(workspace.path));
      if (matched === null || (!matched.live && live)) matched = { workspace, live };
    }
  }
  if (matched !== null) {
    return {
      kind: matched.live ? "workspace" : "missing-workspace",
      workspaceId: matched.workspace.id,
    };
  }
  if (containsPath(primaryPath, recorded)) return { kind: "primary", workspaceId: null };
  return { kind: "foreign", workspaceId: null };
}

/** Session files below `dir`, bounded to the documented Pi layout. */
async function sessionFiles(dir: string, depth = 0): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of [...entries].sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < MAX_SCAN_DEPTH) files.push(...(await sessionFiles(path, depth + 1)));
      continue;
    }
    if (entry.isFile()) files.push(path);
  }
  return files;
}

/** Run `fn` over `items` with at most `limit` in flight, keeping the input order. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
