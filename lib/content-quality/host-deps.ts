/**
 * Filesystem-backed `ContentQualityDeps` for the extension wiring: the only Content Quality
 * module that touches disk, and only inside the session cwd. Confinement is both lexical
 * (rejecting `..` escapes) and realpath-based: the cwd is resolved through symlinks once,
 * and any path whose real target escapes the real cwd (a symlinked file, or a symlinked
 * directory inside the cwd pointing outside) is rejected. Reads are bounded (256 KiB, `null`
 * when missing, unreadable, not a regular file, or oversized). `otherDocs` is lazy — nothing
 * is read until first access — and bounded: `README.md` plus markdown under `docs/`, at most
 * 40 files of 16 KiB each, traversal itself capped at a fixed number of visited entries and
 * depth (so a huge tree with few qualifying docs cannot cost unbounded work), skipping
 * `node_modules`, `.git`, and worktree trees; a doc that cannot be read is omitted.
 * Uses `node:fs`/`node:path` only.
 */

import { opendirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ContentQualityDeps } from "./run.ts";

const MAX_READ_BYTES = 256 * 1024;
const MAX_OTHER_DOC_BYTES = 16 * 1024;
const MAX_OTHER_DOCS = 40;
const MAX_OTHER_DOC_TRAVERSAL_ENTRIES = 1000;
const MAX_OTHER_DOC_TRAVERSAL_DEPTH = 8;

const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "worktrees",
  ".pi-worktrees",
]);

function isOutside(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/** Resolve `path` against `root`, or null when it escapes the root or is not a usable string. */
function resolveInside(root: string, path: unknown): string | null {
  if (typeof path !== "string" || path === "") return null;
  const target = isAbsolute(path) ? resolve(path) : resolve(root, path);
  if (isOutside(relative(root, target))) return null;
  return target;
}

/**
 * The real path of `target` when it exists and stays inside `realRoot`, else null. Resolving
 * the full real path rejects symlinked files and symlinked intermediate directories that
 * escape the cwd, while still allowing links that stay inside it.
 */
function realPathInside(realRoot: string, target: string): string | null {
  try {
    const real = realpathSync(target);
    if (isOutside(relative(realRoot, real))) return null;
    return real;
  } catch {
    return null;
  }
}

function readBounded(target: string, maxBytes: number): string | null {
  try {
    const stat = statSync(target);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return readFileSync(target, "utf8");
  } catch {
    return null;
  }
}

function toSlashes(path: string): string {
  return path.split(sep).join("/");
}

/**
 * Collect `README.md` plus every markdown file under `docs/`: bounded, sorted, failures
 * omitted. The traversal stops after `MAX_OTHER_DOC_TRAVERSAL_ENTRIES` visited directory
 * entries or beyond `MAX_OTHER_DOC_TRAVERSAL_DEPTH` levels under `docs/`, whichever comes
 * first, so skipping a huge tree costs bounded work even when few docs qualify.
 */
function collectOtherDocs(root: string, realRoot: string): { file: string; text: string }[] {
  const docs: { file: string; text: string }[] = [];
  const add = (target: string): void => {
    if (docs.length >= MAX_OTHER_DOCS) return;
    const real = realPathInside(realRoot, target);
    if (real === null) return;
    const text = readBounded(real, MAX_OTHER_DOC_BYTES);
    if (text === null) return;
    docs.push({ file: toSlashes(relative(root, target)), text });
  };

  add(join(root, "README.md"));

  const docsDir = join(root, "docs");
  if (realPathInside(realRoot, docsDir) === null) return docs;

  let visitedEntries = 0;
  const pending: { dir: string; depth: number }[] = [{ dir: docsDir, depth: 0 }];
  while (pending.length > 0 && docs.length < MAX_OTHER_DOCS) {
    const current = pending.pop();
    if (current === undefined) break;
    const { dir, depth } = current;
    const budget = MAX_OTHER_DOC_TRAVERSAL_ENTRIES - visitedEntries;
    if (budget <= 0) break;
    // Stream the directory instead of readdir: a huge directory must not be enumerated and
    // sorted in full just to visit a bounded number of entries.
    const entries: string[] = [];
    let handle: ReturnType<typeof opendirSync> | null = null;
    try {
      handle = opendirSync(dir);
      for (let read = 0; read < budget; read += 1) {
        const entry = handle.readSync();
        if (entry === null) break;
        entries.push(entry.name);
      }
    } catch {
      continue;
    } finally {
      try {
        handle?.closeSync();
      } catch {
        // Closing a failed directory handle changes nothing.
      }
    }
    entries.sort();
    const subdirs: { dir: string; depth: number }[] = [];
    let stopped = false;
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries > MAX_OTHER_DOC_TRAVERSAL_ENTRIES) {
        stopped = true;
        break;
      }
      if (docs.length >= MAX_OTHER_DOCS) break;
      if (SKIPPED_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      const real = realPathInside(realRoot, full);
      if (real === null) continue;
      let isDir = false;
      try {
        isDir = statSync(real).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (depth < MAX_OTHER_DOC_TRAVERSAL_DEPTH) subdirs.push({ dir: full, depth: depth + 1 });
      } else if (entry.toLowerCase().endsWith(".md")) {
        add(full);
      }
    }
    if (stopped) break;
    // Visit subdirectories in sorted order after this directory's own files.
    pending.push(...subdirs.reverse());
  }
  return docs;
}

/** Build the fs-backed deps for one session cwd; construction itself performs no I/O. */
export function contentQualityDeps(cwd: string): ContentQualityDeps {
  const root = resolve(typeof cwd === "string" && cwd !== "" ? cwd : ".");
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // A missing cwd keeps its lexical root; every realpath lookup then fails closed.
  }
  let cachedOtherDocs: { file: string; text: string }[] | undefined;
  return {
    fileExists(path: string): boolean {
      const target = resolveInside(root, path);
      if (target === null) return false;
      return realPathInside(realRoot, target) !== null;
    },
    readFile(path: string): string | null {
      const target = resolveInside(root, path);
      if (target === null) return null;
      const real = realPathInside(realRoot, target);
      if (real === null) return null;
      return readBounded(real, MAX_READ_BYTES);
    },
    get otherDocs() {
      if (cachedOtherDocs === undefined) cachedOtherDocs = collectOtherDocs(root, realRoot);
      return cachedOtherDocs;
    },
  };
}
