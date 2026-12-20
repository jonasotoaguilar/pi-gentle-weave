/**
 * Filesystem-backed `ContentQualityDeps` for the extension wiring: the only Content Quality
 * module that touches disk, and only inside the session cwd. Lexical confinement rejects any
 * path resolving outside `cwd` (including `..` escapes); reads are bounded (256 KiB, `null`
 * when missing, unreadable, not a regular file, or oversized). `otherDocs` is lazy — nothing
 * is read until first access — and bounded: `README.md` plus all markdown under `docs/`, at most 40 files
 * of 16 KiB each, skipping `node_modules`, `.git`, and worktree trees; a doc that cannot be
 * read is omitted. Uses `node:fs`/`node:path` only.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ContentQualityDeps } from "./run.ts";

const MAX_READ_BYTES = 256 * 1024;
const MAX_OTHER_DOC_BYTES = 16 * 1024;
const MAX_OTHER_DOCS = 40;

const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "worktrees",
  ".pi-worktrees",
]);

/** Resolve `path` against `root`, or null when it escapes the root or is not a usable string. */
function resolveInside(root: string, path: unknown): string | null {
  if (typeof path !== "string" || path === "") return null;
  const target = isAbsolute(path) ? resolve(path) : resolve(root, path);
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return target;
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

/** Collect `README.md` plus every markdown file under `docs/`: bounded, sorted, failures omitted. */
function collectOtherDocs(root: string): { file: string; text: string }[] {
  const docs: { file: string; text: string }[] = [];
  const add = (target: string): void => {
    if (docs.length >= MAX_OTHER_DOCS) return;
    const text = readBounded(target, MAX_OTHER_DOC_BYTES);
    if (text === null) return;
    docs.push({ file: toSlashes(relative(root, target)), text });
  };

  add(join(root, "README.md"));

  const pending: string[] = [join(root, "docs")];
  while (pending.length > 0 && docs.length < MAX_OTHER_DOCS) {
    const dir = pending.pop() ?? "";
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      continue;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (docs.length >= MAX_OTHER_DOCS) break;
      if (SKIPPED_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) subdirs.push(full);
      else if (entry.toLowerCase().endsWith(".md")) add(full);
    }
    // Visit subdirectories in sorted order after this directory's own files.
    pending.push(...subdirs.reverse());
  }
  return docs;
}

/** Build the fs-backed deps for one session cwd; construction itself performs no I/O. */
export function contentQualityDeps(cwd: string): ContentQualityDeps {
  const root = resolve(typeof cwd === "string" && cwd !== "" ? cwd : ".");
  let cachedOtherDocs: { file: string; text: string }[] | undefined;
  return {
    fileExists(path: string): boolean {
      const target = resolveInside(root, path);
      if (target === null) return false;
      try {
        return existsSync(target);
      } catch {
        return false;
      }
    },
    readFile(path: string): string | null {
      const target = resolveInside(root, path);
      if (target === null) return null;
      return readBounded(target, MAX_READ_BYTES);
    },
    get otherDocs() {
      if (cachedOtherDocs === undefined) cachedOtherDocs = collectOtherDocs(root);
      return cachedOtherDocs;
    },
  };
}
