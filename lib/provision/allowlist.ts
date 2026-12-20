import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, matchesGlob, normalize, relative, sep } from "node:path";
import { copyFileWithDigest } from "./digest.ts";
import { ProvisionError } from "./errors.ts";
import type { ProvisionManifestEntry } from "./types.ts";

const GLOB_CHARS = /[*?[\]{}]/;
const DIRECTORY_EXCLUSIONS = new Set([".git", "node_modules"]);

/** Default allowlist: ignored local environment and test configuration files copied privately. */
export const DEFAULT_PROVISIONING_ALLOWLIST = [
  ".env",
  ".env.*",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pnpmrc",
  "config/master.key",
  "config/credentials/*.key",
  "GoogleService-Info.plist",
  "google-services.json",
] as const;

function isFsError(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function toPosix(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

/**
 * Validate one allowlist entry as a repository-relative, workspace-contained path or glob.
 * Returns the normalized POSIX form. Traversal, absolute paths and reserved trees are rejected.
 */
export function validateAllowlistEntry(entry: string): string {
  if (typeof entry !== "string" || entry.trim().length === 0) {
    throw new ProvisionError(
      "invalid-allowlist-entry",
      "Provisioning allowlist entries must be non-empty strings",
      typeof entry === "string" ? entry : null,
    );
  }
  const reject = (reason: string): never => {
    throw new ProvisionError(
      "invalid-allowlist-entry",
      `Provisioning rejected allowlist entry "${entry}": ${reason}`,
      entry,
    );
  };
  if (entry.includes("\0")) reject("entry contains a NUL byte");
  if (isAbsolute(entry) || /^[A-Za-z]:/.test(entry)) reject("entry must be repository-relative");
  const segments = entry.split("/");
  if (segments.some((segment) => segment === "..")) reject("entry contains a parent traversal");
  if (segments.some((segment) => segment === "" || segment === ".")) {
    reject("entry must be a normalized relative path");
  }
  const first = segments[0];
  if (first === ".git") reject("the Git administrative tree cannot be allowlisted");
  if (first === "node_modules") {
    reject("node_modules is provisioned by the node_modules strategy, not the allowlist");
  }
  return toPosix(normalize(entry));
}

function hasGlob(entry: string): boolean {
  return GLOB_CHARS.test(entry);
}

function staticPrefix(entry: string): string {
  const segments = entry.split("/");
  const firstGlob = segments.findIndex((segment) => GLOB_CHARS.test(segment));
  const prefix = firstGlob === -1 ? segments : segments.slice(0, firstGlob);
  return prefix.join("/");
}

/** Throw when a resolved path leaves the source root (symlink escape or traversal). */
function assertContained(rootReal: string, resolved: string, entry: string): void {
  const rel = relative(rootReal, resolved);
  const inside = rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
  if (inside) return;
  throw new ProvisionError(
    "symlink-escape",
    `Provisioning rejected allowlist entry "${entry}": it resolves outside the source checkout`,
    entry,
  );
}

interface CopyState {
  sourceRoot: string;
  workspaceRoot: string;
  copied: Set<string>;
  entries: ProvisionManifestEntry[];
}

/** Walk one allowlisted path and copy every matching file, preserving restrictive modes. */
async function copyPath(
  state: CopyState,
  relativePath: string,
  entry: string,
  matched: (relativePath: string) => boolean,
): Promise<void> {
  const absolute = join(state.sourceRoot, relativePath);
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(absolute);
  } catch (error) {
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return;
    throw error;
  }

  if (info.isSymbolicLink()) {
    if (!matched(relativePath)) return;
    const resolved = await realpath(absolute).catch(() => null);
    if (resolved === null) return;
    assertContained(state.sourceRoot, resolved, entry);
    let targetInfo: Awaited<ReturnType<typeof lstat>>;
    try {
      targetInfo = await stat(resolved);
    } catch (error) {
      if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return;
      throw error;
    }
    if (!targetInfo.isFile()) return;
    const destination = join(state.workspaceRoot, relativePath);
    if (state.copied.has(relativePath) || (await pathExists(destination))) return;
    await mkdir(dirname(destination), { recursive: true });
    const digest = await copyFileWithDigest(resolved, destination);
    await chmod(destination, targetInfo.mode & 0o777);
    state.copied.add(relativePath);
    state.entries.push({
      strategy: "copy",
      path: toPosix(relativePath),
      bytes: targetInfo.size,
      digest,
    });
    return;
  }

  const resolved = await realpath(absolute);
  assertContained(state.sourceRoot, resolved, entry);

  if (info.isDirectory()) {
    const children = (await readdir(absolute, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const child of children) {
      if (DIRECTORY_EXCLUSIONS.has(child.name)) continue;
      await copyPath(state, join(relativePath, child.name), entry, matched);
    }
    return;
  }

  if (!info.isFile() || !matched(relativePath)) return;
  const destination = join(state.workspaceRoot, relativePath);
  if (state.copied.has(relativePath) || (await pathExists(destination))) return;
  await mkdir(dirname(destination), { recursive: true });
  const digest = await copyFileWithDigest(absolute, destination);
  await chmod(destination, info.mode & 0o777);
  state.copied.add(relativePath);
  state.entries.push({
    strategy: "copy",
    path: toPosix(relativePath),
    bytes: info.size,
    digest,
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copy the allowlisted local configuration (for example `.env`) from `sourceRoot` into
 * `workspaceRoot`. Only listed entries are copied; ignored files are never copied wholesale.
 * Every entry and every symlink it reaches must resolve inside the source checkout.
 */
export async function copyAllowlisted(
  sourceRoot: string,
  workspaceRoot: string,
  allowlist: readonly string[],
): Promise<ProvisionManifestEntry[]> {
  const sourceReal = await realpath(sourceRoot);
  const state: CopyState = {
    sourceRoot: sourceReal,
    workspaceRoot: await realpath(workspaceRoot),
    copied: new Set<string>(),
    entries: [],
  };

  for (const rawEntry of allowlist) {
    const entry = validateAllowlistEntry(rawEntry);
    if (hasGlob(entry)) {
      const prefix = staticPrefix(entry);
      const matched = (relativePath: string) => matchesGlob(toPosix(relativePath), entry);
      await copyPath(state, prefix, entry, matched);
      continue;
    }
    const prefix = `${entry}/`;
    await copyPath(
      state,
      entry,
      entry,
      (relativePath) => relativePath === entry || relativePath.startsWith(prefix),
    );
  }

  return state.entries;
}
