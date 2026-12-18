/**
 * Cheap branch state for primary-checkout protection.
 *
 * The checked-out branch is read straight from `.git/HEAD` (following a `gitdir:` `.git` file for
 * linked worktrees) instead of spawning Git on every tool call, so external branch switches are
 * seen immediately. Only the repository's principal branch is cached, keyed by repository path and
 * the configured base ref, because that name changes rarely and its resolution still uses Git.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { type DefaultBranchConfig, principalBranchName } from "./default-branch.ts";

export interface PrimaryBranchFacts {
  /** Branch checked out at the checkout, or null for detached HEAD or an unreadable repository. */
  primaryBranch: string | null;
  /** Local principal branch of the repository, or null when it could not be resolved. */
  principalBranch: string | null;
}

const principalCache = new Map<string, string>();

/** Resolve the Git directory of a checkout: `.git` directory for primary, `gitdir:` file for worktree. */
function gitDirOf(checkoutPath: string): string | null {
  const dotGit = join(checkoutPath, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
  } catch {
    return null;
  }
  try {
    const content = readFileSync(dotGit, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/.exec(content);
    if (match === null) return null;
    const raw = (match[1] ?? "").trim();
    if (raw === "") return null;
    return isAbsolute(raw) ? raw : resolve(checkoutPath, raw);
  } catch {
    return null;
  }
}

/** Git's ref-name shape rules, enough to reject malformed HEAD refs like `bad branch`. */
function isValidBranchName(name: string): boolean {
  if (name === "" || name === "@" || name.startsWith("-")) return false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  if (/[~^:?*[\]\\]/.test(name)) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  return name
    .split("/")
    .every(
      (part) =>
        part !== "" && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"),
    );
}

/** Shared git directory of a linked worktree (`commondir`), or the checkout's own git dir. */
function commonGitDirOf(gitDir: string): string {
  try {
    const raw = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (raw !== "") return isAbsolute(raw) ? raw : resolve(gitDir, raw);
  } catch {
    // Primary checkouts have no commondir file.
  }
  return gitDir;
}

function packedRefExists(commonDir: string, refName: string): boolean {
  try {
    const packed = readFileSync(join(commonDir, "packed-refs"), "utf8");
    for (const line of packed.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
      const parts = trimmed.split(/\s+/);
      if (parts[1] === refName) return true;
    }
  } catch {
    // No packed-refs file means only loose refs exist.
  }
  return false;
}

/**
 * Resolve a branch ref to its ultimate branch name, following symbolic aliases (a branch that
 * points at `refs/heads/main` is main), and requiring the ref to exist so an unborn branch fails
 * closed. Returns null for unborn, dangling, cyclic or malformed refs.
 */
function resolveBranchRef(commonDir: string, branch: string): string | null {
  let current = branch;
  const seen = new Set<string>();
  for (let depth = 0; depth < 8; depth += 1) {
    if (!isValidBranchName(current) || seen.has(current)) return null;
    seen.add(current);
    let content: string | null = null;
    try {
      content = readFileSync(
        join(commonDir, "refs", "heads", ...current.split("/")),
        "utf8",
      ).trim();
    } catch {
      content = null;
    }
    if (content !== null) {
      if (content.startsWith("ref:")) {
        const target = content.slice("ref:".length).trim();
        if (!target.startsWith("refs/heads/")) return null;
        current = target.slice("refs/heads/".length);
        continue;
      }
      return /^[0-9a-f]{40,64}$/i.test(content) ? current : null;
    }
    if (packedRefExists(commonDir, `refs/heads/${current}`)) return current;
    return null;
  }
  return null;
}

/**
 * The branch checked out at `checkoutPath`, read from `.git/HEAD`. Returns null for a detached
 * HEAD, an unborn branch, a malformed HEAD or any unreadable state, which callers treat as unknown
 * (fail closed). Symbolic branch aliases resolve to their target branch.
 */
export function readHeadBranch(checkoutPath: string): string | null {
  try {
    const gitDir = gitDirOf(checkoutPath);
    if (gitDir === null) return null;
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const match = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (match === null) return null;
    const branch = (match[1] ?? "").trim();
    if (!isValidBranchName(branch)) return null;
    return resolveBranchRef(commonGitDirOf(gitDir), branch);
  } catch {
    return null;
  }
}

function configSignature(config?: DefaultBranchConfig | string | null): string {
  if (typeof config === "string") return config.trim();
  const baseRef = config?.naming?.baseRef ?? config?.baseRef ?? null;
  return baseRef === null ? "" : baseRef.trim();
}

function cacheKey(repoPath: string, config?: DefaultBranchConfig | string | null): string {
  return `${resolve(repoPath)}\u0000${configSignature(config)}`;
}

/** Cached principal branch; only resolved values are cached so unknown keeps retrying/failing closed. */
async function principalBranchFor(
  repoPath: string,
  config?: DefaultBranchConfig | string | null,
): Promise<string | null> {
  const key = cacheKey(repoPath, config);
  const cached = principalCache.get(key);
  if (cached !== undefined) return cached;
  const resolved = await principalBranchName(
    repoPath,
    typeof config === "string" ? { baseRef: config } : config,
  );
  if (resolved !== null) principalCache.set(key, resolved);
  return resolved;
}

/**
 * Branch facts for a primary checkout: the live checked-out branch plus the cached principal
 * branch. Every call reflects the current HEAD, so switching branches outside Pi is seen at once.
 */
export async function primaryBranchFacts(
  repoPath: string,
  config?: DefaultBranchConfig | string | null,
): Promise<PrimaryBranchFacts> {
  return {
    primaryBranch: readHeadBranch(repoPath),
    principalBranch: await principalBranchFor(repoPath, config),
  };
}

/** Forget cached principal branches (session start, config reload, tests). */
export function clearPrincipalBranchCache(): void {
  principalCache.clear();
}
