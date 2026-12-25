/**
 * Complete project session discovery.
 *
 * Pi stores a conversation as one JSONL file whose first line is a `session` header carrying the
 * immutable session id and the cwd the session was recorded in (docs/session-format.md). Discovery
 * reads only that header and the session facts helper (bounded head and tail), so a long history is
 * never parsed line by line: the tail supplies the last activity timestamp and the latest
 * `session_info` name, and an entry in the middle of a large file is deliberately not read. A
 * session that never started (header only, or only notices) is never imported or pruned into a row.
 *
 * Every discovered session is classified against the repository (managed workspace, missing
 * workspace, primary checkout or foreign) and imported non-destructively: session files are only
 * read, an existing session record is never overwritten or reordered, and a failed import is rolled
 * back completely.
 *
 * Only the session groups relevant to this repository are read: Pi names each group directory
 * after the cwd its sessions were recorded in, so the groups for the primary checkout, every
 * managed workspace (current and previous paths) and their subdirectories are candidates, as are
 * the groups holding files of already-known sessions of this repository, groups whose decoded
 * path canonicalizes into a known workspace/repository path (a symlink spelling of one folds to
 * a different group name), and the ungrouped files at the top of the session directory. A group
 * of another project contributes nothing here, so its files' headers are never opened.
 */

import { existsSync, type Dirent } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { resolveRepository } from "../git/index.ts";
import type { Registry } from "../registry/index.ts";
import { canonicalizeAbsolute } from "../shared/paths.ts";
import type { RepositoryRecord, SessionId, WorkspaceId, WorkspaceRecord } from "../types.ts";
import { canonicalPath, containsPath, pathExists } from "./paths.ts";
import { readSessionFacts } from "./title.ts";

/** Bytes read for the header line; every Pi session header is far smaller. */
const HEADER_BYTES = 64 * 1024;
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
  /** Registry rows removed because their session never started. */
  pruned: SessionId[];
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
 * Only candidate session groups (see the module note) have their headers read.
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

  const files = await sessionFiles(
    input.sessionDir,
    await candidateGroupNames(input, repository.id, primaryPath, workspaces),
  );
  const report: SessionImportReport = { added: [], skipped: [], collided: [], pruned: [] };
  const sessions: DiscoveredSession[] = [];
  const pending: DiscoveredSession[] = [];
  const pruned: SessionId[] = [];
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
    if (seen.has(header.id)) {
      report.collided.push({
        sessionId: header.id,
        file,
        reason: `session ${header.id} was already found in this discovery and is never overwritten`,
      });
      continue;
    }
    seen.add(header.id);
    const known = input.registry.sessions.get(header.id);
    if (known !== null) {
      // Known sessions skip path classification entirely (the expensive realpath probe) and only
      // refresh facts when their file changed or their stored time cannot be the real activity.
      const inspect =
        known.name === null || activityMayBeStale(known.lastActivityAt, header.mtimeMs);
      if (!inspect) continue;
      const facts = await readSessionFacts(file);
      if (facts === null) continue;
      if (known.name === null && !known.meaningful && !facts.started) {
        // The row was recorded before the session had a turn: it is not a conversation.
        pruned.push(known.id);
        continue;
      }
      const nextName = known.name ?? facts.name;
      const nextFile = file;
      if (
        known.file !== nextFile ||
        known.name !== nextName ||
        known.lastActivityAt !== facts.lastActivityAt
      ) {
        input.registry.sessions.upsert({
          id: known.id,
          repositoryId: known.repositoryId,
          file: nextFile,
          name: facts.name,
          lastActivityAt: facts.lastActivityAt,
        });
      }
      continue;
    }
    const facts = await readSessionFacts(file);
    if (facts === null) {
      report.skipped.push({
        file,
        sessionId: header.id,
        reason: `session ${header.id} could not be read`,
      });
      continue;
    }
    if (!facts.started) {
      // A header-only or notice-only file never became a conversation: never imported or listed.
      report.skipped.push({
        file,
        sessionId: header.id,
        reason: `session ${header.id} never started (no user message or name)`,
      });
      continue;
    }
    const placement = await classify(header.cwd, primaryPath, workspaces);
    const discovered: DiscoveredSession = {
      id: header.id,
      file,
      cwd: header.cwd,
      name: facts.name,
      createdAt: header.createdAt,
      lastActivityAt: facts.lastActivityAt,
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
    pending.push(discovered);
  }

  if (pending.length > 0) {
    const added = importSessions(input.registry, repository, pending);
    report.added.push(...added);
  }
  if (pruned.length > 0) {
    report.pruned.push(...input.registry.sessions.removeMany(pruned));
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
        lastActivityAt: session.lastActivityAt,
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
  /** File modification time, used to decide whether a known session needs a fact refresh. */
  mtimeMs: number;
}

/** True when the stored activity could be the legacy upsert time or the file changed since. */
function activityMayBeStale(stored: number, mtimeMs: number): boolean {
  if (!Number.isFinite(stored) || stored <= 0) return true;
  return Math.abs(stored - mtimeMs) > 1000;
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
      mtimeMs,
    };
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

/** The inner part of Pi's group directory name for a recorded cwd (no surrounding `--`). */
function groupInnerName(cwd: string): string {
  return resolve(cwd)
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-");
}

/**
 * Group directory names worth matching by encoded prefix: the exact group of, and every
 * subgroup below, the primary checkout and each managed workspace path (resolved and canonical
 * forms). The returned canonical bases additionally let the caller admit a group whose decoded
 * path canonicalizes into one of them, covering a symlink spelling whose fold differs.
 */
async function candidateGroupNames(
  input: DiscoverProjectSessionsInput,
  repositoryId: string,
  primaryPath: string,
  workspaces: readonly WorkspaceRecord[],
): Promise<{
  inners: readonly string[];
  knownDirs: ReadonlySet<string>;
  canonicalBases: readonly string[];
}> {
  const inners = new Set<string>();
  const bases = [primaryPath, resolve(input.repoPath)];
  for (const workspace of workspaces) {
    bases.push(workspace.path, ...workspace.previousPaths);
  }
  for (const base of bases) {
    if (base === "") continue;
    inners.add(groupInnerName(base));
    inners.add(groupInnerName(await canonicalPath(base)));
  }
  const knownDirs = new Set<string>();
  for (const session of input.registry.sessions.list({ repositoryId })) {
    if (typeof session.file === "string" && session.file !== "") {
      knownDirs.add(resolve(dirname(session.file)));
    }
  }
  const canonicalBases = new Set<string>();
  for (const base of bases) {
    if (base === "") continue;
    canonicalBases.add(await canonicalPath(base));
  }
  return { inners: [...inners], knownDirs, canonicalBases: [...canonicalBases] };
}

/** Splits of one group inner name to preimage paths worth canonicalizing, with the search bounded. */
const GROUP_PREIMAGE_BUDGET = 4096;

/**
 * Whether some path Pi could have folded into this group name canonicalizes into a known
 * workspace/repository path. The fold replaces every separator (and `:`) with `-`, so a `-` in
 * the inner name may be a separator or a literal hyphen: both readings are tried, pruning a
 * separator reading whose prefix does not exist, which keeps the search to paths actually on
 * disk (a symlink alias of a workspace among them) without opening any session file.
 */
function groupCanonicalizesToKnown(inner: string, canonicalBases: readonly string[]): boolean {
  if (inner === "" || canonicalBases.length === 0) return false;
  const reaches = (candidate: string): boolean =>
    canonicalBases.some((base) => containsPath(base, canonicalizeAbsolute(candidate)));
  // The all-separators reading first: it is the fold's inverse for hyphen-free paths.
  if (reaches(resolve(`/${inner.replace(/-/g, "/")}`))) return true;
  let budget = GROUP_PREIMAGE_BUDGET;
  const search = (pos: number, prefix: string, segment: string): boolean => {
    if (--budget < 0) return false;
    if (pos === inner.length) {
      if (segment === "") return false;
      const full = prefix === "/" ? `/${segment}` : `${prefix}/${segment}`;
      return existsSync(full) && reaches(full);
    }
    const ch = inner.charAt(pos);
    if (ch !== "-") return search(pos + 1, prefix, segment + ch);
    if (segment !== "") {
      const joined = prefix === "/" ? `/${segment}` : `${prefix}/${segment}`;
      if (existsSync(joined) && search(pos + 1, joined, "")) return true;
    }
    return search(pos + 1, prefix, `${segment}-`);
  };
  return search(0, "/", "");
}

/** Whether a group directory name decodes to a path inside a known workspace/repository path. */
function isDecodedKnownGroup(name: string, canonicalBases: readonly string[]): boolean {
  if (!name.startsWith("--") || !name.endsWith("--") || name.length < 4) return false;
  return groupCanonicalizesToKnown(name.slice(2, -2), canonicalBases);
}

/** Whether a top-level directory is a candidate session group for one of the relevant cwds. */
function isCandidateGroup(
  name: string,
  inners: readonly string[],
  dir: string,
  knownDirs: ReadonlySet<string>,
): boolean {
  if (knownDirs.has(resolve(dir))) return true;
  if (!name.startsWith("--") || !name.endsWith("--")) return false;
  for (const inner of inners) {
    if (name === `--${inner}--`) return true;
    // A session recorded in a subdirectory of a relevant cwd lives in a longer group name
    // whose inner part extends the relevant one at a separator boundary.
    if (inner !== "" && name.startsWith(`--${inner}-`)) return true;
  }
  return false;
}

/**
 * Session files below `dir`, bounded to the documented Pi layout: ungrouped files at the top
 * level plus the files of candidate groups only, so headers of other projects' groups stay unread.
 */
async function sessionFiles(
  dir: string,
  candidates: {
    inners: readonly string[];
    knownDirs: ReadonlySet<string>;
    canonicalBases: readonly string[];
  },
): Promise<string[]> {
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
      if (
        entry.name !== "" &&
        (isCandidateGroup(entry.name, candidates.inners, path, candidates.knownDirs) ||
          isDecodedKnownGroup(entry.name, candidates.canonicalBases))
      ) {
        files.push(...(await groupSessionFiles(path)));
      }
      continue;
    }
    if (entry.isFile()) files.push(path);
  }
  return files;
}

/** Session files directly inside one group directory (the documented Pi layout depth). */
async function groupSessionFiles(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return [...entries]
    .sort((left, right) => left.name.localeCompare(right.name))
    .filter((entry) => entry.isFile())
    .map((entry) => join(dir, entry.name));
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
