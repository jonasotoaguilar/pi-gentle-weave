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

/**
 * The branch checked out at `checkoutPath`, read from `.git/HEAD`. Returns null for a detached
 * HEAD or any unreadable/corrupt state, which callers treat as unknown (fail closed).
 */
export function readHeadBranch(checkoutPath: string): string | null {
  try {
    const gitDir = gitDirOf(checkoutPath);
    if (gitDir === null) return null;
    const head = readFileSync(join(gitDir, "HEAD"), "utf8");
    const match = /^ref:\s*refs\/heads\/(.+?)\s*$/.exec(head);
    if (match === null) return null;
    const branch = (match[1] ?? "").trim();
    return branch === "" ? null : branch;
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
