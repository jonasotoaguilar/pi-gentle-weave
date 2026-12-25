import { lstatSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export interface CanonicalizeOptions {
  /**
   * Keep a shared `odd/tasks` symlink ancestor logical: only its real `odd/` parent is
   * canonicalized, so a write addressed through a worktree stays attributed to that worktree.
   */
  preserveSharedOddTasks?: boolean;
}

/** Whether `path` is a shared `odd/tasks` symlink (worktree -> primary checkout). */
function isSharedOddTasks(path: string): boolean {
  if (basename(path) !== "tasks" || basename(dirname(path)) !== "odd") return false;
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function sharedOddTasksForm(absolute: string): string | null {
  for (let ancestor = absolute; ; ancestor = dirname(ancestor)) {
    if (isSharedOddTasks(ancestor)) {
      const parentReal = realpathSync(dirname(ancestor));
      const rest = relative(ancestor, absolute);
      return rest === ""
        ? join(parentReal, "tasks")
        : join(parentReal, "tasks", ...rest.split(sep));
    }
    if (dirname(ancestor) === ancestor) break;
  }
  return null;
}

/**
 * Canonicalize an absolute path through the realpath of its existing ancestor (a new file
 * has none), re-appending the not-yet-existing tail. With `preserveSharedOddTasks`, a shared
 * `odd/tasks` symlink ancestor stays logical as described on the option.
 */
export function canonicalizeAbsolute(absolute: string, options: CanonicalizeOptions = {}): string {
  if (options.preserveSharedOddTasks === true) {
    const logical = sharedOddTasksForm(absolute);
    if (logical !== null) return logical;
  }
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.push(basename(current));
      current = parent;
    }
  }
}

/** Async variant of {@link canonicalizeAbsolute}; the shared-symlink pre-pass is sync-only. */
export async function canonicalizeAbsoluteAsync(
  absolute: string,
  options: CanonicalizeOptions = {},
): Promise<string> {
  if (options.preserveSharedOddTasks === true) {
    const logical = sharedOddTasksForm(absolute);
    if (logical !== null) return logical;
  }
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = await realpath(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Canonical absolute path of `path`: the realpath when it exists, else the resolved input
 * spelling. Unlike {@link canonicalizeAbsoluteAsync}, a missing tail below a symlinked
 * ancestor keeps the alias spelling; lifecycle/session/cleanup callers rely on that.
 */
export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

/** Synchronous {@link canonicalPath}: single-level realpath, resolved input when gone. */
export function canonicalPathSync(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}
