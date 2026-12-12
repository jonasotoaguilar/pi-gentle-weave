import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";

/**
 * Estimated bytes a provisional workspace would release (PRD 4.5.1).
 *
 * The estimate is never a guess: Git administrative data lives in the shared common directory, so
 * `.git` is not counted, symbolic links (a shared `node_modules`, for example) are never followed,
 * and a regular file shared through hard links is counted once per repository. Anything that cannot
 * be read makes the estimate `null` instead of an unreliable number.
 */
export async function measureWorkspaceBytes(
  path: string,
  counted: Set<string> = new Set<string>(),
): Promise<number | null> {
  try {
    return await measureDirectory(path, counted);
  } catch {
    return null;
  }
}

async function measureDirectory(path: string, counted: Set<string>): Promise<number> {
  let total = 0;
  const directory = await opendir(path);
  for await (const entry of directory) {
    if (entry.name === ".git") continue;
    const full = join(path, entry.name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      total += await measureDirectory(full, counted);
      continue;
    }
    if (!info.isFile()) continue;
    if (info.nlink > 1) {
      const key = `${info.dev}:${info.ino}`;
      if (counted.has(key)) continue;
      counted.add(key);
    }
    total += info.size;
  }
  return total;
}
