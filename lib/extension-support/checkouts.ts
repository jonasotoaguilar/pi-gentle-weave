// The checkout questions every entry asks and none of them owns: what state a path is in,
// whether a git listing record names a live checkout, and the one sentence a directory outside
// any repository gets. Stateless on purpose — `files` and the worktree tools read the same
// predicate, so the question is never answered twice with slightly different logic.
import * as fs from "node:fs";
import * as path from "node:path";

/** What a path is: absolute (never through the process cwd), symlink-resolved, and present. */
export interface CheckoutState {
  absolute: string | null;
  real: string | null;
  exists: boolean;
  isDirectory: boolean;
}

// ONE wording for every surface that needs a checkout: the human command and the agent tool both
// answer a directory outside a Git repository with this exact sentence, so neither tells a
// different story about the same condition.
export function notGitRepositoryLine(cwd: any): string {
  return `not a git repository: ${cwd}; run 'git init' first`;
}

// The ONE definition of "is this path a real, live checkout?" Every call site
// resolves through this, so the question is never re-answered with slightly
// different logic.
//
// Returns {absolute, real, exists, isDirectory} and never throws:
// - absolute: the path resolved WITHOUT the process cwd (absolute inputs
//   via path.resolve, which never consults the cwd for them; relative
//   inputs against the repository root). A non-absolute input with no
//   repository root yields no state at all (absolute null).
// - real: the symlink-resolved realpath, or null when the filesystem
//   cannot resolve it (missing checkout, dangling link).
// - exists: something is present (statSync, which FOLLOWS symlinks, so a
//   dangling link reads as absent).
// - isDirectory: that something is a directory — a FILE at the path is
//   not a checkout, so liveness always requires exists && isDirectory.
export function checkoutState(entryPath: any, repoRoot: any): CheckoutState {
  const none: CheckoutState = { absolute: null, real: null, exists: false, isDirectory: false };
  try {
    if (typeof entryPath !== "string" || entryPath.length === 0) return { ...none };
    let absolute: string | null = null;
    try {
      if (path.isAbsolute(entryPath)) absolute = path.resolve(entryPath);
      else {
        if (typeof repoRoot !== "string" || repoRoot.length === 0) return { ...none };
        absolute = path.resolve(repoRoot, entryPath);
      }
    } catch {
      return { ...none };
    }
    if (absolute === null) return { ...none };
    let exists = false;
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(absolute).isDirectory();
      exists = true;
    } catch {
      exists = false;
      isDirectory = false;
    }
    let real: string | null = null;
    try {
      real = fs.realpathSync(absolute);
    } catch {
      real = null;
    }
    return { absolute, real, exists, isDirectory };
  } catch {
    return { absolute: null, real: null, exists: false, isDirectory: false };
  }
}
// A git listing record names a LIVE checkout only through the one
// predicate: its path resolves (absolute inputs directly, relative inputs
// against the repository root, never the process cwd) AND something
// exists there AND it is a directory. A record git still holds for a
// hand-deleted checkout, or for a path replaced by a FILE, is stale: it
// never blocks a create and never reads live in the list.
export function isLiveGitRecord(entry: any, repoRoot: any): boolean {
  if (!entry || typeof entry.path !== "string" || entry.path.length === 0) return false;
  const st = checkoutState(entry.path, repoRoot);
  return st.absolute !== null && st.exists && st.isDirectory;
}
