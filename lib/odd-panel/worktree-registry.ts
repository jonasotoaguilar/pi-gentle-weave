// @ts-nocheck
// The two pure checkout helpers the ODD grouping reads: which listed worktrees
// this package owns (the canonical `<repo>-worktrees` directory rule), and the
// `git worktree list --porcelain` parser (line and `-z` spellings).
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";

export function worktreeDirectoryPath(mainRoot) {
  return join(dirname(mainRoot), `${basename(mainRoot)}-worktrees`);
}

function canonicalCheckoutPath(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  return resolve(normalize(value));
}

function isInsideDirectory(child, parent) {
  const resolvedChild = canonicalCheckoutPath(child);
  const resolvedParent = canonicalCheckoutPath(parent);
  if (resolvedChild === null || resolvedParent === null) return false;
  const comparable =
    process.platform === "win32" ? (value) => value.toLowerCase() : (value) => value;
  const rest = relative(comparable(resolvedParent), comparable(resolvedChild));
  return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
}

function entryPath(entry) {
  return entry && typeof entry.path === "string" && entry.path.length > 0 ? entry.path : null;
}

export function ownedCheckouts(entries, mainRoot) {
  const directory = worktreeDirectoryPath(mainRoot);
  return (Array.isArray(entries) ? entries : []).filter((entry) => {
    // Spec S3: prunable and locked porcelain entries are excluded even when
    // they sit in the owned directory (parsing still carries both flags).
    if (entry && (entry.prunable === true || entry.locked === true)) return false;
    const path = entryPath(entry);
    return path !== null && isInsideDirectory(path, directory);
  });
}

/**
 * True when `value` is an ephemeral worker/child worktree root: the package
 * layouts place delegated children at `<projectRoot>/.workers/<id>` (see
 * `lib/naming/layout.ts` `childPath`) and legacy children at
 * `<projectRoot>/.children/<id>`, so the worktree root's parent segment is
 * `.workers` or `.children`. Real identified workspaces sit directly under
 * the project root (`<slug>-<id>`), never under those segments.
 */
export function isEphemeralWorktreePath(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  const segments = value.split(/[\\/]+/).filter((s) => s.length > 0);
  if (segments.length < 2) return false;
  const parent = segments[segments.length - 2];
  return parent === ".workers" || parent === ".children";
}

export function parseWorktreePorcelain(text) {
  const entries = [];
  let current:
    | {
        path?: string;
        head?: string;
        branch?: string;
        detached?: boolean;
        bare?: boolean;
        prunable?: boolean;
        locked?: boolean;
      }
    | undefined;
  const commit = () => {
    if (current) entries.push(current);
    current = undefined;
  };
  for (const rawLine of String(text ?? "")
    .replaceAll("\0", "\n")
    .split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      commit();
      continue;
    }
    const separator = line.indexOf(" ");
    const field = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? "" : line.slice(separator + 1);
    switch (field) {
      case "worktree":
        commit();
        current = { path: value };
        break;
      case "HEAD":
        if (current) current.head = value;
        break;
      case "branch":
        if (current) current.branch = value.replace(/^refs\/heads\//, "");
        break;
      case "detached":
        if (current) current.detached = true;
        break;
      case "bare":
        if (current) current.bare = true;
        break;
      case "prunable":
        if (current) current.prunable = true;
        break;
      case "locked":
        if (current) current.locked = true;
        break;
    }
  }
  commit();
  return entries;
}
