/**
 * Filesystem-backed `ContentQualityDeps` for the extension wiring: the only Content Quality
 * module that touches disk, and only inside the session cwd. Confinement is both lexical
 * (rejecting `..` escapes) and realpath-based: the cwd is resolved through symlinks once,
 * and any path whose real target escapes the real cwd (a symlinked file, or a symlinked
 * directory inside the cwd pointing outside) is rejected. Reads are bounded (256 KiB, `null`
 * when missing, unreadable, not a regular file, or oversized).
 * Uses `node:fs`/`node:path` only.
 */

import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ContentQualityDeps } from "./run.ts";

const MAX_READ_BYTES = 256 * 1024;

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

/** Build the fs-backed deps for one session cwd; construction itself performs no I/O. */
export function contentQualityDeps(cwd: string): ContentQualityDeps {
  const root = resolve(typeof cwd === "string" && cwd !== "" ? cwd : ".");
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // A missing cwd keeps its lexical root; every realpath lookup then fails closed.
  }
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
  };
}
