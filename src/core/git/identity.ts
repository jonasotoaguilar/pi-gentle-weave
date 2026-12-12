import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newId } from "../ids.ts";

const MARKER_DIR = "pi-workspaces";
const MARKER_FILE = "workspace-id";

function isFsError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * Persist a workspace identity marker inside a worktree's Git administrative
 * directory, outside its tracked working tree.
 */
export async function writeIdentityMarker(adminDir: string, workspaceId: string): Promise<void> {
  const markerDir = join(adminDir, MARKER_DIR);
  await mkdir(markerDir, { recursive: true });
  const markerPath = join(markerDir, MARKER_FILE);
  const tempPath = join(markerDir, `.workspace-id-${newId()}`);
  await writeFile(tempPath, workspaceId, { flag: "wx" });
  try {
    await rename(tempPath, markerPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/** Read the workspace identity marker from a worktree administrative directory. */
export async function readIdentityMarker(adminDir: string): Promise<string | null> {
  try {
    const value = (await readFile(join(adminDir, MARKER_DIR, MARKER_FILE), "utf8")).trim();
    return value.length > 0 ? value : null;
  } catch (error) {
    if (isFsError(error, "ENOENT")) return null;
    throw error;
  }
}
