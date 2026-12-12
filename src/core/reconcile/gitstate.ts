/**
 * Git plumbing the reconciliation engine needs beyond the public layer: durable pre-apply
 * snapshots, content generations, scratch candidate trees and the exact per-path state that
 * has to survive an integration.
 *
 * Everything here runs through `runGit` and a private `GIT_INDEX_FILE`, so the parent index,
 * HEAD, branch and stash are never used as scratch space.
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSnapshot, runGit } from "../git/index.ts";
import { newId } from "../ids.ts";
import { type ParentState, ParentUnmergedError } from "./types.ts";

/** Split NUL-delimited git output, dropping only the trailing terminator. */
export function nulTokens(value: string): string[] {
  if (value.length === 0) return [];
  const parts = value.split("\0");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

export interface TreeEntry {
  mode: string;
  hash: string;
}

function scratchEnv(indexFile: string): Record<string, string> {
  return { GIT_INDEX_FILE: indexFile };
}

/** Absolute path of the worktree root containing `repoPath`. */
export async function repositoryTopLevel(repoPath: string): Promise<string> {
  const { stdout } = await runGit(repoPath, ["rev-parse", "--show-toplevel"]);
  return stdout.trim();
}

export async function headRevision(repoPath: string): Promise<string | null> {
  const result = await runGit(repoPath, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
  return result.code === 0 ? result.stdout.trim() : null;
}

/** Tree of the parent index. Writing a tree object never modifies the index. */
export async function indexTree(repoPath: string): Promise<string> {
  return (await runGit(repoPath, ["write-tree"])).stdout.trim();
}

/**
 * Tree of the parent working-tree content (tracked modifications, staged and unstaged content,
 * deletions and eligible untracked files), built in a temporary index.
 */
export async function worktreeTree(repoPath: string): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), "pi-ws-reconcile-tree-"));
  const env = scratchEnv(join(tempDir, "index"));
  try {
    const head = await headRevision(repoPath);
    await runGit(repoPath, head === null ? ["read-tree", "--empty"] : ["read-tree", head], { env });
    await runGit(repoPath, ["add", "-A", "--", "."], { env });
    return (await runGit(repoPath, ["write-tree"], { env })).stdout.trim();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/** Stable fingerprint of the parent content: HEAD, index content and worktree content. */
export function generationOf(
  head: string | null,
  indexTreeHash: string,
  worktreeTreeHash: string,
): string {
  return createHash("sha256")
    .update(`${head ?? ""}\0${indexTreeHash}\0${worktreeTreeHash}`)
    .digest("hex");
}

/** Repository-relative paths with unresolved merge entries in the parent index. */
export async function unmergedPaths(repoPath: string): Promise<string[]> {
  const { stdout } = await runGit(repoPath, [
    "diff",
    "--name-only",
    "-z",
    "--diff-filter=U",
    "--",
    ".",
  ]);
  return nulTokens(stdout);
}

export interface ParentContentGeneration {
  headRevision: string | null;
  indexTreeHash: string;
  worktreeTreeHash: string;
  generation: string;
}

/** Read the parent content generation without writing any object. */
export async function readParentGeneration(repoPath: string): Promise<ParentContentGeneration> {
  const head = await headRevision(repoPath);
  const indexTreeHash = await indexTree(repoPath);
  const worktreeTreeHash = await worktreeTree(repoPath);
  return {
    headRevision: head,
    indexTreeHash,
    worktreeTreeHash,
    generation: generationOf(head, indexTreeHash, worktreeTreeHash),
  };
}

/**
 * Full detection state: the parent content generation plus a durable snapshot of the worktree
 * content, so an interrupted publication can restore exactly what was there before.
 */
export async function readParentState(
  repoPath: string,
  parentWorkspaceId: string,
): Promise<ParentState> {
  const conflicts = await unmergedPaths(repoPath);
  if (conflicts.length > 0) {
    throw new ParentUnmergedError(parentWorkspaceId, conflicts);
  }

  const head = await headRevision(repoPath);
  const indexTreeHash = await indexTree(repoPath);
  const snapshot = await captureSnapshot(repoPath, { snapshotId: `reconcile-${newId()}` });
  return {
    parentWorkspaceId,
    headRevision: head,
    indexTreeHash,
    worktreeTreeHash: snapshot.treeHash,
    preApplyCommit: snapshot.commitHash,
    generation: generationOf(head, indexTreeHash, snapshot.treeHash),
  };
}

/**
 * Repository-relative paths whose content or mode differs between two trees. Renames surface as
 * the deletion of the old path plus the addition of the new one, so every path a publication has
 * to write is present.
 */
export async function changedPathsBetween(
  repoPath: string,
  fromTree: string,
  toTree: string,
): Promise<string[]> {
  const { stdout } = await runGit(repoPath, [
    "diff-tree",
    "-r",
    "-z",
    "--no-commit-id",
    "--name-only",
    fromTree,
    toTree,
  ]);
  return [...new Set(nulTokens(stdout))];
}

/** Every entry of a tree, keyed by repository-relative path. */
export async function treeEntries(
  repoPath: string,
  treeHash: string,
): Promise<Map<string, TreeEntry>> {
  const { stdout } = await runGit(repoPath, ["ls-tree", "-r", "-z", treeHash]);
  const entries = new Map<string, TreeEntry>();
  for (const record of nulTokens(stdout)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , hash] = record.slice(0, tab).split(" ");
    if (mode === undefined || hash === undefined) continue;
    entries.set(record.slice(tab + 1), { mode, hash });
  }
  return entries;
}

export interface PathStates {
  /** Paths whose worktree content differs from the index. */
  unstaged: Set<string>;
  /** Non-ignored untracked paths. */
  untracked: Set<string>;
}

/** Staging state of the parent worktree, per path. */
export async function readPathStates(repoPath: string): Promise<PathStates> {
  const unstaged = await runGit(repoPath, ["diff", "--name-only", "-z", "--", "."]);
  const untracked = await runGit(repoPath, ["ls-files", "-z", "--others", "--exclude-standard"]);
  return {
    unstaged: new Set(nulTokens(unstaged.stdout)),
    untracked: new Set(nulTokens(untracked.stdout)),
  };
}

/** Stage-0 index entry of a single path, or null when the path is not in the index. */
export async function readIndexEntry(
  repoPath: string,
  path: string,
): Promise<{ mode: string; hash: string } | null> {
  const { stdout } = await runGit(repoPath, ["ls-files", "-s", "-z", "--", path]);
  for (const record of nulTokens(stdout)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, hash, stage] = record.slice(0, tab).split(" ");
    if (stage !== "0" || mode === undefined || hash === undefined) continue;
    if (record.slice(tab + 1) !== path) continue;
    return { mode, hash };
  }
  return null;
}

export interface WorktreeFileState {
  exists: boolean;
  /** Git mode inferred from the filesystem ("120000" for symlinks). */
  mode: string | null;
  symlink: boolean;
  /** Blob hash of the current content, null when the path does not exist. */
  hash: string | null;
}

/** Hash raw content the way git stores it, without writing an object unless asked. */
export async function hashContent(
  repoPath: string,
  content: Buffer | string,
  options: { write?: boolean } = {},
): Promise<string> {
  const args =
    options.write === true ? ["hash-object", "-w", "--stdin"] : ["hash-object", "--stdin"];
  const { stdout } = await runGit(repoPath, args, {
    input: typeof content === "string" ? Buffer.from(content) : content,
  });
  return stdout.trim();
}

function modeFor(mode: number, symlink: boolean): string {
  if (symlink) return "120000";
  return mode & 0o111 ? "100755" : "100644";
}

/** Content state of one path in the parent worktree. */
export async function readWorktreeFile(repoPath: string, path: string): Promise<WorktreeFileState> {
  const absolutePath = join(repoPath, path);
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, mode: null, symlink: false, hash: null };
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    const target = await readlink(absolutePath);
    return {
      exists: true,
      mode: "120000",
      symlink: true,
      hash: await hashContent(repoPath, target),
    };
  }
  const content = await readFile(absolutePath);
  return {
    exists: true,
    mode: modeFor(stats.mode, false),
    symlink: false,
    hash: await hashContent(repoPath, content),
  };
}

export interface CandidateEntry {
  path: string;
  /** Merged content for the path, or null when the path must not exist. */
  entry: TreeEntry | null;
}

export interface Candidate {
  /** Tree of the parent index after the integration. */
  treeHash: string;
  /** Materialized merged content for every surviving entry. */
  contentDirectory: string;
  dispose(): Promise<void>;
}

/**
 * Stage the merged candidate in a scratch index built from the parent index tree, so unrelated
 * staged content is preserved, and materialize the surviving entries for binary-safe writing.
 * No parent file, index entry or ref is touched.
 */
export async function stageCandidate(options: {
  repoPath: string;
  indexTreeHash: string;
  entries: readonly CandidateEntry[];
}): Promise<Candidate> {
  const { repoPath, indexTreeHash, entries } = options;
  const tempDir = await mkdtemp(join(tmpdir(), "pi-ws-reconcile-candidate-"));
  const env = scratchEnv(join(tempDir, "index"));
  const contentDirectory = join(tempDir, "content");
  try {
    await runGit(repoPath, ["read-tree", indexTreeHash], { env });
    for (const { path, entry } of entries) {
      if (entry === null) {
        await runGit(repoPath, ["update-index", "--force-remove", "--", path], { env });
        continue;
      }
      await runGit(
        repoPath,
        ["update-index", "--add", "--cacheinfo", `${entry.mode},${entry.hash},${path}`],
        { env },
      );
    }
    const treeHash = (await runGit(repoPath, ["write-tree"], { env })).stdout.trim();

    await mkdir(contentDirectory, { recursive: true });
    const paths = entries.filter((item) => item.entry !== null).map((item) => item.path);
    if (paths.length > 0) {
      await runGit(
        repoPath,
        ["checkout-index", "-f", "-z", "--stdin", `--prefix=${contentDirectory}/`],
        { env, input: `${paths.join("\0")}\0` },
      );
    }

    return {
      treeHash,
      contentDirectory,
      dispose: () => rm(tempDir, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}
