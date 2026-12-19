import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { UnsupportedContentError } from "./errors.ts";
import { runGit } from "./runner.ts";

const IDENTITY_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "pi-workspaces",
  GIT_AUTHOR_EMAIL: "pi-workspaces@localhost",
  GIT_COMMITTER_NAME: "pi-workspaces",
  GIT_COMMITTER_EMAIL: "pi-workspaces@localhost",
};

/** Split NUL-delimited git output, dropping only the trailing terminator. */
export function splitNul(value: string): string[] {
  if (value.length === 0) return [];
  const parts = value.split("\0");
  while (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

export interface ParsedWorktree {
  path: string;
  head: string | null;
  /** Short branch name, or null when detached/bare. */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

function shortBranch(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

/** Parse `git worktree list --porcelain -z` output. */
export function parseWorktreeList(output: string): ParsedWorktree[] {
  const result: ParsedWorktree[] = [];
  let current: ParsedWorktree | null = null;
  const flush = () => {
    if (current) {
      result.push(current);
      current = null;
    }
  };

  for (const token of output.split("\0")) {
    if (token === "") {
      flush();
      continue;
    }
    if (token.startsWith("worktree ")) {
      flush();
      current = {
        path: token.slice("worktree ".length),
        head: null,
        branch: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (token.startsWith("HEAD ")) {
      current.head = token.slice("HEAD ".length);
    } else if (token.startsWith("branch ")) {
      current.branch = shortBranch(token.slice("branch ".length));
      current.detached = false;
    } else if (token === "detached") {
      current.detached = true;
      current.branch = null;
    } else if (token === "bare") {
      current.bare = true;
    } else if (token === "locked" || token.startsWith("locked ")) {
      current.locked = true;
    } else if (token === "prunable" || token.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  flush();
  return result;
}

export interface TreeBuildResult {
  treeHash: string;
  headRevision: string | null;
}

interface TreeEntry {
  mode: string;
  hash: string;
  path: string;
}

async function listTreeEntries(topLevel: string, revision: string): Promise<TreeEntry[]> {
  const { stdout } = await runGit(topLevel, ["ls-tree", "-r", "-z", revision]);
  const entries: TreeEntry[] = [];
  for (const record of splitNul(stdout)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const fields = record.slice(0, tab).split(" ");
    const mode = fields[0];
    const hash = fields[2];
    const path = record.slice(tab + 1);
    if (!mode || !hash || path.length === 0) continue;
    entries.push({ mode, hash, path });
  }
  return entries;
}

type TreeEntryMap = Map<string, { mode: string; hash: string }>;

async function treeEntryMap(topLevel: string, treeHash: string | null): Promise<TreeEntryMap> {
  const entries = new Map<string, { mode: string; hash: string }>();
  if (treeHash === null) return entries;
  for (const entry of await listTreeEntries(topLevel, treeHash)) {
    entries.set(entry.path, { mode: entry.mode, hash: entry.hash });
  }
  return entries;
}

function sameEntry(
  left: { mode: string; hash: string } | undefined,
  right: { mode: string; hash: string } | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.mode === right.mode && left.hash === right.hash;
}

/** Minimal pathspec-style match for the `exclude` patterns `buildWorktreeTree` accepts. */
function isExcludedPath(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    const trimmed = pattern.replace(/\/$/, "");
    if (path === trimmed || path.startsWith(`${trimmed}/`)) return true;
    let source = "^";
    for (let index = 0; index < trimmed.length; index += 1) {
      const char = trimmed[index] ?? "";
      if (char === "*") {
        if (trimmed[index + 1] === "*") {
          source += ".*";
          index += 1;
        } else {
          source += "[^/]*";
        }
      } else if (char === "?") {
        source += "[^/]";
      } else {
        source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    return new RegExp(`${source}$`).test(path);
  });
}

async function detectLfsPaths(
  topLevel: string,
  paths: string[],
  env: Record<string, string>,
): Promise<string[]> {
  const unique = [...new Set(paths.filter((path) => path.length > 0))];
  if (unique.length === 0) return [];
  const { stdout } = await runGit(topLevel, ["check-attr", "--stdin", "-z", "filter"], {
    env,
    input: `${unique.join("\0")}\0`,
  });
  const parts = splitNul(stdout);
  const lfsPaths: string[] = [];
  for (let index = 0; index + 2 < parts.length; index += 3) {
    const path = parts[index];
    const attribute = parts[index + 1];
    const value = parts[index + 2];
    if (path && attribute === "filter" && value === "lfs") {
      lfsPaths.push(path);
    }
  }
  return lfsPaths;
}

async function listStagedGitlinks(
  topLevel: string,
  env: Record<string, string>,
): Promise<string[]> {
  const { stdout } = await runGit(topLevel, ["ls-files", "-s", "-z"], { env });
  const paths: string[] = [];
  for (const record of splitNul(stdout)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (meta[0] === "160000" && path.length > 0) paths.push(path);
  }
  return paths;
}

/**
 * Build a tree of the worktree's current content using a private temporary index.
 * Never reads or writes the workspace index, HEAD, branch, stash or working files.
 */
export async function buildWorktreeTree(
  workspacePath: string,
  exclude: string[] = [],
): Promise<TreeBuildResult> {
  const topLevel = (await runGit(workspacePath, ["rev-parse", "--show-toplevel"])).stdout.trim();
  const tempDir = await mkdtemp(join(tmpdir(), "pi-workspaces-index-"));
  const env: Record<string, string> = { GIT_INDEX_FILE: join(tempDir, "index") };
  const excluded = exclude.map((pattern) => `:(exclude,top)${pattern}`);

  try {
    const head = await runGit(topLevel, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
    const headRevision = head.code === 0 ? head.stdout.trim() : null;

    const trackedEntries = headRevision ? await listTreeEntries(topLevel, headRevision) : [];
    const trackedSubmodules = trackedEntries
      .filter((entry) => entry.mode === "160000")
      .map((entry) => entry.path);
    if (trackedSubmodules.length > 0) {
      throw new UnsupportedContentError("submodule", trackedSubmodules);
    }

    const untrackedArgs = ["ls-files", "-z", "--others", "--exclude-standard"];
    if (excluded.length > 0) untrackedArgs.push("--", ".", ...excluded);
    const untracked = await runGit(topLevel, untrackedArgs, { env });
    const untrackedPaths = splitNul(untracked.stdout);

    const candidates = [...trackedEntries.map((entry) => entry.path), ...untrackedPaths];
    const lfsPaths = await detectLfsPaths(topLevel, candidates, env);
    if (lfsPaths.length > 0) {
      throw new UnsupportedContentError("lfs", lfsPaths);
    }

    await runGit(topLevel, headRevision ? ["read-tree", headRevision] : ["read-tree", "--empty"], {
      env,
    });

    const addArgs = ["add", "-A", "--", "."];
    for (const pattern of excluded) addArgs.push(pattern);
    await runGit(topLevel, addArgs, { env });

    const stagedSubmodules = await listStagedGitlinks(topLevel, env);
    if (stagedSubmodules.length > 0) {
      throw new UnsupportedContentError("submodule", stagedSubmodules);
    }

    const treeHash = (await runGit(topLevel, ["write-tree"], { env })).stdout.trim();
    return { treeHash, headRevision };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Tree of the workspace index, read from a scratch copy so the real index file is untouched. */
async function copyIndexTreeHash(topLevel: string): Promise<string | null> {
  const pathResult = await runGit(topLevel, ["rev-parse", "--git-path", "index"], {
    allowFailure: true,
  });
  const indexPath = pathResult.stdout.trim();
  if (pathResult.code !== 0 || indexPath === "") return null;
  const resolved = isAbsolute(indexPath) ? indexPath : join(topLevel, indexPath);
  const tempDir = await mkdtemp(join(tmpdir(), "pi-workspaces-index-tree-"));
  const copyPath = join(tempDir, "index");
  try {
    try {
      await copyFile(resolved, copyPath);
    } catch (error) {
      // No index file yet is an empty index; anything else is a real failure to read it.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_TREE_HASH;
      throw error;
    }
    const result = await runGit(topLevel, ["write-tree"], {
      env: { GIT_INDEX_FILE: copyPath },
      allowFailure: true,
    });
    return result.code === 0 ? result.stdout.trim() || null : null;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export interface RetainedTreeResult extends TreeBuildResult {
  headTreeHash: string | null;
  indexTreeHash: string | null;
}

/**
 * Build the tree a finished child retains, comparing the base tree against the HEAD tree, the
 * index tree and the working result tree. A staged or committed edit whose working copy was
 * later restored to the base content is masked in the working result tree alone, so for every
 * path where the working result still equals base but HEAD or the index differs from base, the
 * HEAD/index entry (index preferred, as the later layer) is overlaid onto the working tree.
 * Paths the working tree changed itself are kept as-is, so an overlay entry that would sit at
 * the same path as a file/directory the working tree now has (`generated` staged, then
 * `generated/kept.txt` in the working copy, or the reverse) is dropped in favour of the working
 * content. When HEAD and the index both equal the
 * base tree this is exactly `buildWorktreeTree`. The workspace index, HEAD and working files
 * are never modified: the index tree is read with `write-tree` and the overlay is staged in a
 * private temporary index.
 */
export async function buildRetainedWorktreeTree(
  workspacePath: string,
  baseTreeHash: string,
  exclude: string[] = [],
): Promise<RetainedTreeResult> {
  const working = await buildWorktreeTree(workspacePath, exclude);
  const topLevel = (await runGit(workspacePath, ["rev-parse", "--show-toplevel"])).stdout.trim();
  const headResult = working.headRevision
    ? await runGit(topLevel, ["rev-parse", "--verify", `${working.headRevision}^{tree}`], {
        allowFailure: true,
      })
    : null;
  const headTreeHash =
    headResult !== null && headResult.code === 0 ? headResult.stdout.trim() || null : null;
  // An unmerged index has no tree; HEAD alone then carries the committed layer. The tree is
  // read from a temporary copy of the index file: `write-tree` records a cache-tree extension,
  // which would rewrite the real index bytes even though no entry changes.
  const indexTreeHash = await copyIndexTreeHash(topLevel);
  const result: RetainedTreeResult = {
    treeHash: working.treeHash,
    headRevision: working.headRevision,
    headTreeHash,
    indexTreeHash,
  };
  if (
    (headTreeHash === null || headTreeHash === baseTreeHash) &&
    (indexTreeHash === null || indexTreeHash === baseTreeHash)
  ) {
    return result;
  }

  const [baseEntries, headEntries, indexEntries, workingEntries] = await Promise.all([
    treeEntryMap(topLevel, baseTreeHash),
    treeEntryMap(topLevel, headTreeHash),
    treeEntryMap(topLevel, indexTreeHash),
    treeEntryMap(topLevel, working.treeHash),
  ]);
  const paths = new Set([
    ...baseEntries.keys(),
    ...headEntries.keys(),
    ...indexEntries.keys(),
    ...workingEntries.keys(),
  ]);
  const overlay: Array<{
    path: string;
    entry: { mode: string; hash: string } | null;
    source: "index" | "head";
  }> = [];
  for (const path of paths) {
    if (isExcludedPath(path, exclude)) continue;
    // Only a path the working copy left at its base state can be masked; a working change
    // there is the worker's latest word and already survives in the working tree.
    if (!sameEntry(workingEntries.get(path), baseEntries.get(path))) continue;
    const indexEntry = indexEntries.get(path);
    const headEntry = headEntries.get(path);
    const baseEntry = baseEntries.get(path);
    if (!sameEntry(indexEntry, baseEntry)) {
      overlay.push({ path, entry: indexEntry ?? null, source: "index" });
    } else if (!sameEntry(headEntry, baseEntry)) {
      overlay.push({ path, entry: headEntry ?? null, source: "head" });
    }
  }
  // A masked entry can name a file where the working tree now has a directory (or the reverse):
  // the working change at the neighbouring path is the worker's latest word, so the overlay
  // entry conflicting with a working path that stays in the tree is dropped. Between overlay
  // entries themselves the index, as the later layer, wins over HEAD.
  const overlayByPath = new Map(overlay.map((item) => [item.path, item]));
  const retainedWorkingPaths = [...workingEntries.keys()].filter(
    (path) => !overlayByPath.has(path),
  );
  const structurallyConflicts = (path: string, other: string): boolean =>
    other.startsWith(`${path}/`) || path.startsWith(`${other}/`);
  const effectiveOverlay = overlay.filter((item) => {
    if (item.entry === null) return true;
    if (retainedWorkingPaths.some((other) => structurallyConflicts(item.path, other))) {
      return false;
    }
    return !overlay.some(
      (other) =>
        other !== item &&
        other.entry !== null &&
        other.source === "index" &&
        item.source === "head" &&
        structurallyConflicts(item.path, other.path),
    );
  });
  if (effectiveOverlay.length === 0) return result;

  const submodulePaths = effectiveOverlay
    .filter((item) => item.entry?.mode === "160000")
    .map((item) => item.path);
  if (submodulePaths.length > 0) {
    throw new UnsupportedContentError("submodule", submodulePaths);
  }
  const lfsPaths = await detectLfsPaths(
    topLevel,
    effectiveOverlay.map((item) => item.path),
    {},
  );
  if (lfsPaths.length > 0) {
    throw new UnsupportedContentError("lfs", lfsPaths);
  }

  const tempDir = await mkdtemp(join(tmpdir(), "pi-workspaces-retained-index-"));
  const env: Record<string, string> = { GIT_INDEX_FILE: join(tempDir, "index") };
  try {
    await runGit(topLevel, ["read-tree", working.treeHash], { env });
    // Removals first: adding a file where a masked directory's entries still sit in the
    // temporary index (or the reverse) is a file/directory conflict for `update-index`.
    const orderedOverlay = [
      ...effectiveOverlay.filter((item) => item.entry === null),
      ...effectiveOverlay.filter((item) => item.entry !== null),
    ];
    for (const { path, entry } of orderedOverlay) {
      if (entry === null) {
        await runGit(topLevel, ["update-index", "--force-remove", "--", path], { env });
        continue;
      }
      await runGit(
        topLevel,
        ["update-index", "--add", "--cacheinfo", `${entry.mode},${entry.hash},${path}`],
        { env },
      );
    }
    result.treeHash = (await runGit(topLevel, ["write-tree"], { env })).stdout.trim();
    return result;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/** Create a commit object wrapping a tree, parented on `headRevision` when present. */
export async function commitTree(
  repoPath: string,
  treeHash: string,
  headRevision: string | null,
  message: string,
): Promise<string> {
  const args = ["commit-tree", treeHash, "-m", message];
  if (headRevision) args.push("-p", headRevision);
  const { stdout } = await runGit(repoPath, args, { env: IDENTITY_ENV });
  return stdout.trim();
}
