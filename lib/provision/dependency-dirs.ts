import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { runGit } from "../git/runner.ts";
import { ProvisionError } from "./errors.ts";

/**
 * Default dependency-directory basenames auto-detected at any depth in a source worktree. The list
 * spans the common JavaScript, Python, Go/Rust/PHP, Elixir, Java/Gradle and Terraform layouts.
 */
export const DEFAULT_PROVISIONING_DEPENDENCY_DIRS = [
  "node_modules",
  ".venv",
  "venv",
  "vendor",
  "target",
  "deps",
  "_build",
  ".build",
  ".gradle",
  ".terraform",
] as const;

/**
 * Whether one configured dependency directory is a safe single-segment basename: no path
 * separators, `..`, NUL, absolute roots or the Git administrative tree.
 */
export function isSafeDependencyDirBasename(entry: unknown): entry is string {
  if (typeof entry !== "string" || entry.length === 0 || entry.trim() !== entry) return false;
  if (entry === "." || entry === ".git" || entry.includes("..") || entry.includes("\0")) {
    return false;
  }
  if (entry.includes("/") || entry.includes("\\")) return false;
  if (isAbsolute(entry) || /^[A-Za-z]:/.test(entry)) return false;
  return true;
}

/** Validate the configured dependency-directory list, naming any rejected basename. */
export function validateDependencyDirs(entries: readonly string[]): string[] {
  const validated: string[] = [];
  for (const entry of entries) {
    if (!isSafeDependencyDirBasename(entry)) {
      throw new ProvisionError(
        "invalid-dependency-dir",
        `Provisioning rejected dependency directory "${typeof entry === "string" ? entry : String(entry)}": it must be a safe basename with no separators, ".." or absolute path`,
        typeof entry === "string" ? entry : null,
      );
    }
    validated.push(entry);
  }
  return validated;
}

function validRelativePath(raw: string): string | null {
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (trimmed === "" || trimmed.includes("\0")) return null;
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) return null;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    return null;
  return trimmed;
}

async function rootFallbackDirectories(
  sourceRoot: string,
  allowed: ReadonlySet<string>,
): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(sourceRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (!allowed.has(entry.name)) continue;
    try {
      const info = await stat(join(sourceRoot, entry.name));
      if (info.isDirectory()) found.push(entry.name);
    } catch {
      // A disappeared or unreadable entry is skipped like a missing directory.
    }
  }
  return found;
}

async function isGitWorktree(sourceRoot: string): Promise<boolean> {
  const result = await runGit(sourceRoot, ["rev-parse", "--is-inside-work-tree"], {
    allowFailure: true,
  });
  return result.code === 0 && result.stdout.trim() === "true";
}

/**
 * Whether a matching directory is untracked (nothing versioned inside it). Ignored and
 * not-yet-ignored untracked dependency dirs are both provisionable: provisioning guards any
 * not-ignored provisioned dir with a local `info/exclude` rule (see `git-safety.ts`), so its
 * symlinks can never be staged. Tracked directories are never provisioned over.
 */
async function isUntrackedDirectory(sourceRoot: string, relativeDir: string): Promise<boolean> {
  const tracked = await runGit(sourceRoot, ["ls-files", "-z", "--", relativeDir], {
    allowFailure: true,
  });
  return tracked.code === 0 && tracked.stdout.length === 0;
}

async function walkDependencyDirs(
  sourceRoot: string,
  relativeDir: string,
  allowed: ReadonlySet<string>,
  found: Set<string>,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(
      relativeDir === "" ? sourceRoot : join(sourceRoot, relativeDir.split("/").join(sep)),
      { withFileTypes: true },
    );
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const candidate = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
    const fullPath = join(sourceRoot, candidate.split("/").join(sep));
    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      if (!allowed.has(entry.name)) continue;
      try {
        isDirectory = (await stat(fullPath)).isDirectory();
      } catch {
        continue;
      }
    } else if (!isDirectory) {
      continue;
    }
    if (allowed.has(entry.name)) {
      const valid = validRelativePath(candidate);
      if (valid !== null && (await isUntrackedDirectory(sourceRoot, valid))) {
        found.add(valid);
      }
      // Never descend into a matched dependency directory.
      continue;
    }
    await walkDependencyDirs(sourceRoot, candidate, allowed, found);
  }
}

/**
 * Discover untracked dependency directories matching `dependencyDirs` anywhere in the source
 * worktree, whether already ignored or not (provisioning hides not-ignored ones locally).
 * Matched directories are never descended into; tracked paths are never returned. When Git
 * cannot list the source (for example a plain directory fixture), matching directories at the
 * source root are used as a fallback.
 */
export async function discoverDependencyDirs(
  sourceRoot: string,
  dependencyDirs: readonly string[],
): Promise<string[]> {
  const validated = validateDependencyDirs(dependencyDirs);
  const allowed = new Set(validated);
  if (allowed.size === 0) return [];

  const discovered = new Set<string>();
  if (await isGitWorktree(sourceRoot)) {
    await walkDependencyDirs(sourceRoot, "", allowed, discovered);
  } else {
    for (const candidate of await rootFallbackDirectories(sourceRoot, allowed)) {
      discovered.add(candidate);
    }
  }
  return [...discovered].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}
