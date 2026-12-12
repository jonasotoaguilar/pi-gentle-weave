import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";

/** Canonical absolute path; falls back to the resolved input when the path is gone. */
export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  return realpath(absolute).catch(() => absolute);
}

/** Whether the path exists. An unreadable path fails closed and counts as present. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** True when `child` is `parent` or lives inside it. */
export function containsPath(parent: string, child: string): boolean {
  if (parent === child) return true;
  const prefix = parent.endsWith("/") ? parent : `${parent}/`;
  return child.startsWith(prefix);
}

/** Human-readable message of an unknown thrown value. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
