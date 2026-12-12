/**
 * Publication of a staged candidate: journaled pre-apply state, per-file atomic writes and the
 * rollback/replay routine shared by inline failure handling and `recoverInterruptedIntegrations`.
 *
 * Cross-file filesystem atomicity is not assumed. Every entry records the parent index entry and
 * worktree content that existed before publication, in a durable private snapshot, so a partial
 * update can be restored exactly once.
 */

import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runGit } from "../git/index.ts";
import type { Registry } from "../registry/index.ts";
import {
  readIndexEntry,
  readWorktreeFile,
  type TreeEntry,
  type WorktreeFileState,
} from "./gitstate.ts";
import {
  EXECUTABLE_MODE,
  type FileWriteRequest,
  type IntegrationFailure,
  PUBLISH_JOURNAL_OPERATION,
  type PublishEntry,
  RECONCILE_JOURNAL_SCOPE,
  type ReconcileHooks,
  SYMLINK_MODE,
} from "./types.ts";

/** Journal payload of one publication; the durable record a recovery run replays or rolls back. */
export interface PublishJournalPayload {
  integrationId: string;
  parentWorkspaceId: string;
  repoPath: string;
  /** Commit holding the parent worktree content before publication. */
  preApplyCommit: string;
  parentRevision: string | null;
  parentGeneration: string;
  mergedTreeHash: string;
  candidateTreeHash: string;
  entries: PublishEntry[];
}

export type FileWriter = (request: FileWriteRequest) => Promise<void>;

/** Atomic per-file writer: temp file in the target directory, then rename (or unlink/symlink). */
export async function defaultWriteFile(request: FileWriteRequest): Promise<void> {
  const { absolutePath } = request;
  if (request.mode === null) {
    await rm(absolutePath, { force: true });
    return;
  }
  await mkdir(dirname(absolutePath), { recursive: true });
  if (request.mode === SYMLINK_MODE) {
    await rm(absolutePath, { force: true });
    await symlink(request.link ?? "", absolutePath);
    return;
  }
  // Unique per attempt and created exclusively: a name this writer reserved for itself can
  // collide with a path the user already owns, and that path must never be truncated or removed.
  const tempPath = `${absolutePath}.${randomBytes(8).toString("hex")}.pi-ws.tmp`;
  let created = false;
  try {
    await writeFile(tempPath, request.content ?? Buffer.alloc(0), { flag: "wx" });
    created = true;
    await chmod(tempPath, request.mode === EXECUTABLE_MODE ? 0o755 : 0o644);
    await rename(tempPath, absolutePath);
  } catch (error) {
    // Only the file this call created is removed; an EEXIST leaves the foreign path untouched.
    if (created) await rm(tempPath, { force: true });
    throw error;
  }
}

export function resolveWriter(hooks: ReconcileHooks | undefined): FileWriter {
  const injected = hooks?.writeFile;
  if (injected === undefined) return defaultWriteFile;
  return async (request) => {
    await injected(request);
  };
}

/** Build the before/after record for each path the integration will touch. */
export async function planEntries(options: {
  repoPath: string;
  mergedEntries: Map<string, TreeEntry>;
  deltaPaths: readonly string[];
  unstaged: Set<string>;
  untracked: Set<string>;
}): Promise<PublishEntry[]> {
  const { repoPath, mergedEntries, deltaPaths, unstaged, untracked } = options;
  const entries: PublishEntry[] = [];
  for (const path of deltaPaths) {
    const merged = mergedEntries.get(path);
    const index = await readIndexEntry(repoPath, path);
    const worktree = await readWorktreeFile(repoPath, path);
    // A path the parent had unstaged or untracked before stays unstaged: the engine never
    // silently stages content the parent had not staged. Everything else is staged so the
    // integrated content is reviewable and committable as one unit.
    entries.push({
      path,
      staged: !unstaged.has(path) && !untracked.has(path),
      before: {
        worktreeExists: worktree.exists,
        mode: worktree.mode,
        symlink: worktree.symlink,
        hash: worktree.hash,
        index,
      },
      after:
        merged === undefined
          ? { exists: false, hash: null, mode: null, symlink: false }
          : {
              exists: true,
              hash: merged.hash,
              mode: merged.mode,
              symlink: merged.mode === SYMLINK_MODE,
            },
    });
  }
  return entries;
}

async function writeRequestFor(
  entry: PublishEntry,
  repoPath: string,
  contentDirectory: string,
): Promise<FileWriteRequest> {
  const absolutePath = join(repoPath, entry.path);
  if (!entry.after.exists || entry.after.mode === null) {
    return { path: entry.path, absolutePath, content: null, mode: null, link: null };
  }
  if (entry.after.mode === SYMLINK_MODE) {
    const link = await readlink(join(contentDirectory, entry.path));
    return { path: entry.path, absolutePath, content: null, mode: SYMLINK_MODE, link };
  }
  const content = await readFile(join(contentDirectory, entry.path));
  return { path: entry.path, absolutePath, content, mode: entry.after.mode, link: null };
}

async function writeIndexEntry(repoPath: string, entry: PublishEntry): Promise<void> {
  if (!entry.staged) return;
  if (entry.after.exists && entry.after.mode !== null && entry.after.hash !== null) {
    await runGit(repoPath, [
      "update-index",
      "--add",
      "--cacheinfo",
      `${entry.after.mode},${entry.after.hash},${entry.path}`,
    ]);
    return;
  }
  await runGit(repoPath, ["update-index", "--force-remove", "--", entry.path]);
}

export interface PublishResult {
  applied: boolean;
  journalId: number | null;
  failure: IntegrationFailure | null;
  /** True when the journal entry stayed open because the restore could not be written. */
  recoveryRequired: boolean;
}

/**
 * Publish the planned entries. The journal entry is opened before the first parent byte changes
 * and is completed only after every file and index entry is in place.
 */
export async function publishCandidate(options: {
  repoPath: string;
  registry: Registry;
  payload: PublishJournalPayload;
  entries: readonly PublishEntry[];
  contentDirectory: string;
  writer: FileWriter;
}): Promise<PublishResult> {
  const { repoPath, registry, payload, entries, contentDirectory, writer } = options;
  const journalId = registry.journal.start(
    RECONCILE_JOURNAL_SCOPE,
    PUBLISH_JOURNAL_OPERATION,
    payload,
  );

  try {
    for (const entry of entries) {
      await writer(await writeRequestFor(entry, repoPath, contentDirectory));
      await writeIndexEntry(repoPath, entry);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    try {
      const rollback = await rollbackPublication({ payload, writer });
      if (rollback.skipped.length > 0) {
        // A path could not be restored: keep the entry open so recovery finishes the rollback
        // instead of recording the publication as rolled back while the parent is modified.
        return { applied: false, journalId, failure: "publish_failed", recoveryRequired: true };
      }
      registry.journal.rollBack(journalId, {
        ...payload,
        applied: false,
        reason,
        restored: rollback.restored,
        skipped: rollback.skipped,
      });
      return { applied: false, journalId, failure: "publish_failed", recoveryRequired: false };
    } catch {
      // The restore could not be written either: leave the entry open for recovery.
      return { applied: false, journalId, failure: "publish_failed", recoveryRequired: true };
    }
  }

  registry.journal.complete(journalId, { ...payload, applied: true });
  return { applied: true, journalId, failure: null, recoveryRequired: false };
}

function worktreeMatches(state: WorktreeFileState, after: PublishEntry["after"]): boolean {
  if (!after.exists) return !state.exists;
  return state.exists && state.hash === after.hash && state.mode === after.mode;
}

function worktreeMatchesBefore(state: WorktreeFileState, before: PublishEntry["before"]): boolean {
  if (!before.worktreeExists) return !state.exists;
  return state.exists && state.hash === before.hash && state.mode === before.mode;
}

function indexMatches(
  current: { mode: string; hash: string } | null,
  expected: { mode: string; hash: string } | null,
): boolean {
  if (expected === null) return current === null;
  return current !== null && current.mode === expected.mode && current.hash === expected.hash;
}

export interface EntryAudit {
  path: string;
  /** The live state equals the recorded after-state. */
  applied: boolean;
  /** The live state equals the recorded pre-apply state. */
  restored: boolean;
}

/** Classify the live parent state against the journal record. */
export async function auditPublication(
  repoPath: string,
  payload: PublishJournalPayload,
): Promise<EntryAudit[]> {
  const audits: EntryAudit[] = [];
  for (const entry of payload.entries) {
    const worktree = await readWorktreeFile(repoPath, entry.path);
    const index = await readIndexEntry(repoPath, entry.path);
    const afterIndex =
      entry.after.exists && entry.after.mode !== null && entry.after.hash !== null
        ? { mode: entry.after.mode, hash: entry.after.hash }
        : null;
    const applied =
      worktreeMatches(worktree, entry.after) &&
      (entry.staged ? indexMatches(index, afterIndex) : indexMatches(index, entry.before.index));
    // The pre-apply state is compared by content hash as well as mode, so a path whose file was
    // written but whose index entry was not updated reads as "neither", never as restored.
    const restored =
      worktreeMatchesBefore(worktree, entry.before) && indexMatches(index, entry.before.index);
    audits.push({ path: entry.path, applied, restored });
  }
  return audits;
}

/** Materialize the recorded pre-apply content into a temporary directory. */
async function materializePreApply(
  repoPath: string,
  commitHash: string,
  paths: readonly string[],
): Promise<{ directory: string; dispose: () => Promise<void> }> {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-ws-reconcile-preapply-"));
  const directory = join(tempDir, "content");
  const env = { GIT_INDEX_FILE: join(tempDir, "index") };
  await mkdir(directory, { recursive: true });
  try {
    await runGit(repoPath, ["read-tree", commitHash], { env });
    if (paths.length > 0) {
      await runGit(repoPath, ["checkout-index", "-f", "-z", "--stdin", `--prefix=${directory}/`], {
        env,
        input: `${paths.join("\0")}\0`,
      });
    }
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
  return {
    directory,
    dispose: () => rm(tempDir, { recursive: true, force: true }),
  };
}

async function restoreRequest(
  entry: PublishEntry,
  repoPath: string,
  contentDirectory: string,
): Promise<FileWriteRequest> {
  const absolutePath = join(repoPath, entry.path);
  if (!entry.before.worktreeExists || entry.before.mode === null) {
    return { path: entry.path, absolutePath, content: null, mode: null, link: null };
  }
  if (entry.before.mode === SYMLINK_MODE) {
    const link = await readlink(join(contentDirectory, entry.path));
    return { path: entry.path, absolutePath, content: null, mode: SYMLINK_MODE, link };
  }
  const content = await readFile(join(contentDirectory, entry.path));
  return { path: entry.path, absolutePath, content, mode: entry.before.mode, link: null };
}

async function restoreIndexEntry(repoPath: string, entry: PublishEntry): Promise<void> {
  if (entry.before.index === null) {
    await runGit(repoPath, ["update-index", "--force-remove", "--", entry.path]);
    return;
  }
  await runGit(repoPath, [
    "update-index",
    "--add",
    "--cacheinfo",
    `${entry.before.index.mode},${entry.before.index.hash},${entry.path}`,
  ]);
}

export interface RollbackResult {
  /** Paths this call restored to their recorded pre-apply state. */
  restored: string[];
  /** Paths still not matching their pre-apply state after the restore attempt. */
  skipped: string[];
}

/**
 * Restore every entry that does not already carry its recorded pre-apply state, whether the
 * interruption left the integrated content in place or only half of it. Paths that already match
 * the pre-apply state are left untouched, so the routine is idempotent.
 */
export async function rollbackPublication(options: {
  payload: PublishJournalPayload;
  writer: FileWriter;
}): Promise<RollbackResult> {
  const { payload, writer } = options;
  const repoPath = payload.repoPath;
  const audits = await auditPublication(repoPath, payload);
  const toRestore = payload.entries.filter((_, index) => audits[index]?.restored !== true);
  if (toRestore.length === 0) return { restored: [], skipped: [] };

  const paths = toRestore.filter((entry) => entry.before.worktreeExists).map((entry) => entry.path);
  const preImages = await materializePreApply(repoPath, payload.preApplyCommit, paths);
  try {
    const restored: string[] = [];
    for (const entry of toRestore) {
      await writer(await restoreRequest(entry, repoPath, preImages.directory));
      await restoreIndexEntry(repoPath, entry);
      restored.push(entry.path);
    }
    // The rollback is complete only when every path verifiably matches its pre-apply state.
    const verified = await auditPublication(repoPath, payload);
    const skipped = payload.entries
      .filter((_, index) => verified[index]?.restored !== true)
      .map((entry) => entry.path);
    return { restored, skipped };
  } finally {
    await preImages.dispose();
  }
}
