import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newId } from "../ids.ts";
import type { ProvisionManifestEntry, ProvisionMarkerRecord } from "../provision/types.ts";

const MARKER_DIR = "pi-workspaces";
const MARKER_FILE = "workspace-id";

/** File recording what provisioning put inside a worktree, beside the identity marker. */
export const PROVISION_MANIFEST_FILE = "provision-manifest.json";

/** Current persisted provision-manifest format version. */
export const PROVISION_MANIFEST_VERSION = 2;

/**
 * A persisted provisioning footprint: the recorded entries plus the provisioning source the
 * entries were mirrored from (the `sourcePath` passed to `provisionWorkspace`). Version 1
 * documents carried no source and read back with `source: null`.
 */
export interface ProvisionManifestDocument {
  version: number;
  entries: ProvisionManifestEntry[];
  source: string | null;
}

const MANIFEST_STRATEGIES = new Set(["copy", "private", "clone", "symlink"]);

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

const SHA256_HEX = /^[0-9a-f]{64}$/i;

function isSafeRelativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    !value.startsWith("/") &&
    !value.split("/").includes("..") &&
    !value.split("/").includes("")
  );
}

/**
 * Normalize a recorded platform-marker record (`marker: {path, sha256}`, with the flat
 * `markerPath`/`markerSha256` spellings read as aliases). A malformed record yields null so the
 * marker path fails closed instead of invalidating the whole manifest.
 */
function readMarkerRecord(entry: Record<string, unknown>): ProvisionMarkerRecord | undefined {
  const raw = entry.marker;
  if (typeof raw === "object" && raw !== null) {
    const record = raw as { path?: unknown; sha256?: unknown };
    if (
      isSafeRelativePath(record.path) &&
      typeof record.sha256 === "string" &&
      SHA256_HEX.test(record.sha256)
    ) {
      return { path: record.path, sha256: record.sha256.toLowerCase() };
    }
    return undefined;
  }
  if (
    isSafeRelativePath(entry.markerPath) &&
    typeof entry.markerSha256 === "string" &&
    SHA256_HEX.test(entry.markerSha256)
  ) {
    return { path: entry.markerPath, sha256: entry.markerSha256.toLowerCase() };
  }
  return undefined;
}

const DIGEST_HEX = /^[0-9a-f]{64}$/i;

function isManifestEntry(value: unknown): value is ProvisionManifestEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as { strategy?: unknown; path?: unknown; bytes?: unknown };
  if (typeof entry.strategy !== "string" || !MANIFEST_STRATEGIES.has(entry.strategy)) return false;
  if (!isSafeRelativePath(entry.path)) return false;
  if (entry.bytes !== undefined && (typeof entry.bytes !== "number" || entry.bytes < 0)) {
    return false;
  }
  return true;
}

/** A well-formed recorded content digest, or undefined (the entry then fails closed). */
function readDigest(entry: Record<string, unknown>): string | undefined {
  return typeof entry.digest === "string" && DIGEST_HEX.test(entry.digest)
    ? entry.digest.toLowerCase()
    : undefined;
}

/**
 * Persist the provisioning footprint of a worktree inside its Git administrative directory,
 * beside the identity marker and outside the tracked working tree. The write is atomic
 * (temp file, then rename), like the identity marker.
 */
export async function writeProvisionManifest(
  adminDir: string,
  entries: readonly ProvisionManifestEntry[],
  source?: string | null,
): Promise<void> {
  const markerDir = join(adminDir, MARKER_DIR);
  await mkdir(markerDir, { recursive: true });
  const manifestPath = join(markerDir, PROVISION_MANIFEST_FILE);
  const tempPath = join(markerDir, `.provision-manifest-${newId()}`);
  const payload = `${JSON.stringify(
    { version: PROVISION_MANIFEST_VERSION, entries, source: source ?? null },
    null,
    2,
  )}\n`;
  await writeFile(tempPath, payload, { flag: "wx" });
  try {
    await rename(tempPath, manifestPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Read the persisted provisioning footprint document (entries plus recorded source) from a
 * worktree administrative directory. Version 1 documents are read with `source: null`;
 * returns null when no manifest exists or the stored document is not a well-formed manifest.
 */
export async function readProvisionManifestDocument(
  adminDir: string,
): Promise<ProvisionManifestDocument | null> {
  let raw: string;
  try {
    raw = await readFile(join(adminDir, MARKER_DIR, PROVISION_MANIFEST_FILE), "utf8");
  } catch (error) {
    if (isFsError(error, "ENOENT")) return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown; source?: unknown };
    if (parsed.version !== 1 && parsed.version !== PROVISION_MANIFEST_VERSION) return null;
    if (!Array.isArray(parsed.entries) || !parsed.entries.every(isManifestEntry)) return null;
    if (parsed.version === PROVISION_MANIFEST_VERSION) {
      if (
        parsed.source !== null &&
        parsed.source !== undefined &&
        typeof parsed.source !== "string"
      ) {
        return null;
      }
    }
    const document: ProvisionManifestDocument = {
      version: parsed.version,
      entries: parsed.entries.map((entry) => ({
        strategy: entry.strategy,
        path: entry.path,
        ...(entry.bytes === undefined ? {} : { bytes: entry.bytes }),
        ...(() => {
          const digest = readDigest(entry as unknown as Record<string, unknown>);
          return digest === undefined ? {} : { digest };
        })(),
      })),
      source:
        parsed.version === PROVISION_MANIFEST_VERSION && typeof parsed.source === "string"
          ? parsed.source
          : null,
    };
    // Marker records ride along on their entries (normalized); malformed ones drop out.
    for (const [index, entry] of parsed.entries.entries()) {
      const marker = readMarkerRecord(entry as unknown as Record<string, unknown>);
      const target = document.entries[index];
      if (marker !== undefined && target !== undefined) target.marker = marker;
    }
    return document;
  } catch {
    return null;
  }
}

/**
 * Read the persisted provisioning footprint from a worktree administrative directory. Returns
 * null when no manifest exists (a worktree created before manifests were recorded) or when the
 * stored document is not a well-formed manifest. Version 1 documents read as before.
 */
export async function readProvisionManifest(
  adminDir: string,
): Promise<ProvisionManifestEntry[] | null> {
  const document = await readProvisionManifestDocument(adminDir);
  return document === null ? null : document.entries;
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
