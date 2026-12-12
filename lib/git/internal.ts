import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  path: string;
}

async function listTreeEntries(topLevel: string, revision: string): Promise<TreeEntry[]> {
  const { stdout } = await runGit(topLevel, ["ls-tree", "-r", "-z", revision]);
  const entries: TreeEntry[] = [];
  for (const record of splitNul(stdout)) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const mode = record.slice(0, tab).split(" ")[0];
    const path = record.slice(tab + 1);
    if (!mode || path.length === 0) continue;
    entries.push({ mode, path });
  }
  return entries;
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
