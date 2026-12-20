/**
 * The one predicate that owns "is this repository-relative ignored path a provisioned artifact
 * of this worktree".
 *
 * Primary source is the footprint provisioning recorded for the worktree
 * (`<adminDir>/pi-workspaces/provision-manifest.json`, see `../git/identity.ts`). Each entry
 * carries a digest of what provisioning actually wrote, computed while provisioning wrote
 * it (`./digest.ts`): the copied bytes for `copy`, a tree digest for every dependency
 * strategy. Verification recomputes the covering entry's digest from the worktree exactly
 * as recorded and accepts a path only on equality — never against the live source, which
 * may have moved on since provisioning (an untouched copy still counts after a source
 * update; a worktree edit that happens to match the updated source does not). Entries
 * whose recorded digest is missing (older manifests) fail closed. The platform marker
 * inside a dependency directory stays covered by the entry digest and additionally must
 * reproduce the marker sha256 recorded at provision time; a manifest without a marker
 * record fails closed for that path.
 *
 * Worktrees created before manifests were recorded have none; for those the predicate
 * offers structural proof only, never byte comparison against a live source: a configured
 * dependency dir counts only as a real directory (never a symlink root) whose top-level
 * entries are symlinks resolving inside the primary checkout's same dependency directory
 * (the `symlink` strategy provisioning builds), and the legacy platform marker must be
 * byte-for-byte the marker provisioning would write for the current platform and source.
 * Clone/private copies and allowlist copies without a recorded digest fail closed, as do
 * nested skipped subtrees of an allowlist walk. The shared `odd/tasks` symlink decision
 * also lives here (`hasSharedOddTasks`):
 * `listIgnoredPaths` in `../lifecycle/workstate.ts` delegates to it and filters the shared
 * symlink (and anything reported through it) only where it resolves to the primary checkout's
 * `odd/tasks`.
 *
 * `isProvisionedArtifact` / `matchesProvisioningConfiguration` are the pure, string-only
 * pattern match (no filesystem proof); `isProvisionedArtifactForWorkspace` /
 * `nonProvisionedIgnoredPaths` are the authoritative per-worktree checks.
 */

import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, matchesGlob, relative } from "node:path";
import type { WorkspaceConfig } from "../config.ts";
import {
  type ProvisionManifestDocument,
  readProvisionManifest,
  readProvisionManifestDocument,
} from "../git/identity.ts";
import { runGit } from "../git/runner.ts";
import {
  DEFAULT_PROVISIONING_DEPENDENCY_DIRS,
  isSafeDependencyDirBasename,
} from "./dependency-dirs.ts";
import { computeCopyDigest, computeTreeDigest } from "./digest.ts";
import { PLATFORM_MARKER_FILE, platformSignature } from "./node-modules.ts";
import type { ProvisionManifestEntry } from "./types.ts";

/** The minimum workspace identity the per-worktree predicate needs. */
export interface ProvisionedArtifactWorkspace {
  path: string;
  gitAdminDir?: string | null;
  /** Primary checkout path: the mirror source for the configuration fallback. */
  primaryPath?: string | null;
}

/** Inputs of the pure predicate: the recorded manifest (or null) plus the configuration. */
export interface ProvisionedArtifactOptions {
  /** Recorded footprint, or null when the worktree predates manifest recording. */
  manifest: readonly ProvisionManifestEntry[] | null;
  config: WorkspaceConfig;
}

/** Extra inputs for the per-worktree predicate. */
export interface NonProvisionedIgnoredPathsOptions {
  /** Primary checkout path: the mirror source when the manifest records none. */
  primaryPath?: string | null;
}

const GLOB_CHARS = /[*?[\]{}]/;

/**
 * Normalize a repository-relative path for matching: strip leading `./` and trailing `/` only.
 * Backslashes are ordinary POSIX filename characters and are never rewritten to separators.
 */
function normalizeRelative(path: string): string {
  let normalized = path;
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.endsWith("/") && normalized.length > 1) normalized = normalized.slice(0, -1);
  return normalized;
}

function isInsideEntry(path: string, entries: readonly ProvisionManifestEntry[]): boolean {
  const normalized = normalizeRelative(path);
  if (normalized === "") return false;
  return entries.some((entry) => {
    const entryPath = normalizeRelative(entry.path);
    return normalized === entryPath || normalized.startsWith(`${entryPath}/`);
  });
}

function matchesAllowlist(path: string, allowlist: readonly string[]): boolean {
  for (const rawEntry of allowlist) {
    const entry = normalizeRelative(rawEntry);
    if (entry === "") continue;
    if (GLOB_CHARS.test(entry)) {
      if (matchesGlob(path, entry)) return true;
      continue;
    }
    if (path === entry || path.startsWith(`${entry}/`)) return true;
  }
  return false;
}

function configuredDependencyDirs(config: WorkspaceConfig): Set<string> {
  return new Set(
    (config.provisioning.dependencyDirs ?? [...DEFAULT_PROVISIONING_DEPENDENCY_DIRS]).filter(
      isSafeDependencyDirBasename,
    ),
  );
}

/**
 * Whether `path` follows from the provisioning configuration alone: a dependency-dir basename
 * at any depth, the platform marker inside one, or an allowlist copy. This is the pure pattern
 * match behind the fallback for worktrees that carry no recorded manifest.
 */
/** Directory names the allowlist copy walk (`copyPath` in `./allowlist.ts`) always skips. */
const COPY_WALK_EXCLUSIONS = new Set([".git", "node_modules"]);

/** The path the copy walk starts from for one allowlist entry: the entry, or a glob's static prefix. */
function allowlistWalkRoot(entry: string): string {
  if (!GLOB_CHARS.test(entry)) return entry;
  const segments = entry.split("/");
  const firstGlob = segments.findIndex((segment) => GLOB_CHARS.test(segment));
  return (firstGlob === -1 ? segments : segments.slice(0, firstGlob)).join("/");
}

/**
 * Whether `path` is a would-be allowlist copy the copy walk skips: it matches an allowlist
 * entry, and strictly below that entry's walk root some segment is `.git` or `node_modules`
 * (the walk never descends into such a child, at any depth). Such paths are never
 * provisioned by the copy walk, even when the primary holds the same file there.
 */
function isCopyWalkExcluded(path: string, allowlist: readonly string[]): boolean {
  for (const rawEntry of allowlist) {
    const entry = normalizeRelative(rawEntry);
    if (entry === "") continue;
    const matched = GLOB_CHARS.test(entry)
      ? matchesGlob(path, entry)
      : path === entry || path.startsWith(`${entry}/`);
    if (!matched) continue;
    const root = allowlistWalkRoot(entry);
    if (path === root) continue;
    const below =
      root === "" ? path : path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
    if (below === null) continue;
    if (below.split("/").some((segment) => COPY_WALK_EXCLUSIONS.has(segment))) return true;
  }
  return false;
}

export function matchesProvisioningConfiguration(path: string, config: WorkspaceConfig): boolean {
  const normalized = normalizeRelative(path);
  if (normalized === "") return false;
  if (isCopyWalkExcluded(normalized, config.provisioning.allowlist ?? [])) return false;
  const segments = normalized.split("/");
  const dependencyDirs = configuredDependencyDirs(config);
  if (segments.some((segment) => dependencyDirs.has(segment))) return true;
  // Explicit even though the segment rule above already covers it: the marker only counts
  // inside a provisioned dependency directory.
  if (
    segments.at(-1) === PLATFORM_MARKER_FILE &&
    segments.slice(0, -1).some((segment) => dependencyDirs.has(segment))
  ) {
    return true;
  }
  return matchesAllowlist(normalized, config.provisioning.allowlist ?? []);
}

/**
 * Whether `path` is a provisioned artifact by pattern: decided by the recorded manifest when
 * one exists for the worktree, otherwise by the provisioning configuration. The filesystem
 * proof (real directory kinds, mirror existence in the provisioning source) lives in
 * `isProvisionedArtifactForWorkspace` / `nonProvisionedIgnoredPaths`.
 */
export function isProvisionedArtifact(path: string, options: ProvisionedArtifactOptions): boolean {
  if (options.manifest !== null) return isInsideEntry(path, options.manifest);
  return matchesProvisioningConfiguration(path, options.config);
}

/** The administrative directory holding the worktree's manifest, when it can be resolved. */
async function adminDirFor(workspace: ProvisionedArtifactWorkspace): Promise<string | null> {
  if (workspace.gitAdminDir != null && workspace.gitAdminDir !== "") {
    return workspace.gitAdminDir;
  }
  const result = await runGit(workspace.path, ["rev-parse", "--absolute-git-dir"], {
    allowFailure: true,
  });
  if (result.code !== 0) return null;
  const value = result.stdout.trim();
  return value === "" ? null : value;
}

/**
 * The recorded provisioning footprint of a worktree, or null when it predates manifest
 * recording (or its admin directory cannot be resolved).
 */
export async function loadProvisionManifest(
  workspace: ProvisionedArtifactWorkspace,
): Promise<ProvisionManifestEntry[] | null> {
  const adminDir = await adminDirFor(workspace);
  if (adminDir === null) return null;
  return readProvisionManifest(adminDir);
}

/** The recorded provisioning document (entries plus source) of a worktree, or null. */
export async function loadProvisionManifestDocument(
  workspace: ProvisionedArtifactWorkspace,
): Promise<ProvisionManifestDocument | null> {
  const adminDir = await adminDirFor(workspace);
  if (adminDir === null) return null;
  return readProvisionManifestDocument(adminDir);
}

type LstatInfo = Awaited<ReturnType<typeof lstat>>;

async function lstatOrNull(path: string): Promise<LstatInfo | null> {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

/** Whether `relativePath` in `root` is a REAL directory by lstat (a symlink never counts). */
async function isRealDirectoryIn(root: string, relativePath: string): Promise<boolean> {
  const info = await lstatOrNull(join(root, relativePath));
  return info?.isDirectory() ?? false;
}

/**
 * Whether every parent segment of `relativePath` inside `root` is a real directory by lstat.
 * Provisioning creates only real parent directories for copies; a symlinked parent would
 * smuggle foreign content in under a proven-looking path.
 */
async function hasRealParentDirs(root: string, relativePath: string): Promise<boolean> {
  const segments = relativePath.split("/");
  for (let index = 0; index < segments.length - 1; index += 1) {
    const prefix = segments.slice(0, index + 1).join("/");
    if (!(await isRealDirectoryIn(root, prefix))) return false;
  }
  return true;
}

const DIGEST_HEX = /^[0-9a-f]{64}$/i;

/**
 * Whether the worktree still holds exactly what provisioning recorded for `entry`: the
 * entry's digest, recomputed from the worktree alone (a regular file for `copy`, under
 * real parent directories, never a symlink; a real directory tree for the dependency
 * strategies), must equal the recorded digest. A missing or malformed digest fails
 * closed, so older manifests prove nothing. Results are cached per predicate context so
 * a tree is hashed once, not once per ignored path inside it.
 */
async function matchesRecordedDigest(
  workspacePath: string,
  entry: ProvisionManifestEntry,
  cache: Map<string, Promise<boolean>>,
): Promise<boolean> {
  const recorded = entry.digest;
  if (recorded === undefined || !DIGEST_HEX.test(recorded)) return false;
  const key = `${entry.strategy}:${entry.path}`;
  let pending = cache.get(key);
  if (pending === undefined) {
    pending = (async (): Promise<boolean> => {
      let recomputed: string | null;
      if (entry.strategy === "copy") {
        const info = await lstatOrNull(join(workspacePath, entry.path));
        if (info === null || !info.isFile()) return false;
        if (!(await hasRealParentDirs(workspacePath, entry.path))) return false;
        recomputed = await computeCopyDigest(join(workspacePath, entry.path));
      } else {
        recomputed = await computeTreeDigest(join(workspacePath, entry.path), entry.strategy);
      }
      return recomputed !== null && recomputed.toLowerCase() === recorded.toLowerCase();
    })();
    cache.set(key, pending);
  }
  return pending;
}

/** Whether `absolute` resolves (realpath) inside `rootReal` (the root itself included). */
async function resolvesInside(absolute: string, rootReal: string): Promise<boolean> {
  try {
    const resolved = await realpath(absolute);
    const rel = relative(rootReal, resolved);
    return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("/"));
  } catch {
    return false;
  }
}

/**
 * Legacy structural proof for one symbolically linked dependency entry: a real directory
 * (a `@scope` dir provisioning builds) whose every child is a symlink resolving inside
 * the primary's counterpart directory. The platform marker file is allowed beside the
 * links; its own exact-bytes proof decides for the marker path itself.
 */
async function isLegacyScopeDir(
  absoluteDir: string,
  primaryCounterpartReal: string,
): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(absoluteDir);
  } catch {
    return false;
  }
  if (names.length === 0) return false;
  let sawLink = false;
  for (const name of names) {
    if (name === PLATFORM_MARKER_FILE) continue;
    const child = join(absoluteDir, name);
    const info = await lstatOrNull(child);
    if (info === null || !info.isSymbolicLink()) return false;
    if (!(await resolvesInside(child, primaryCounterpartReal))) return false;
    sawLink = true;
  }
  return sawLink;
}

/**
 * Legacy (no manifest) structural proof for a configured dependency dir: the mirrored
 * `symlink` strategy — a real directory whose top-level entries are symlinks resolving
 * inside the primary checkout's same dependency directory — or a single symlink from the
 * worktree straight onto that primary dependency dir (older provisioning), which owns no
 * data of its own. Scope directories are real dirs of such symlinks. Anything else
 * (real-file copies, links to anywhere else, foreign links) is user content; no bytes are
 * ever compared against the live source.
 */
async function isLegacySymlinkedDep(
  workspacePath: string,
  primaryPath: string | null,
  depPath: string,
  normalized: string,
): Promise<boolean> {
  if (primaryPath === null) return false;
  const depAbsolute = join(workspacePath, depPath);
  const depInfo = await lstatOrNull(depAbsolute);
  if (depInfo === null) return false;
  let primaryDepReal: string;
  try {
    primaryDepReal = await realpath(join(primaryPath, depPath));
  } catch {
    return false;
  }
  if (depInfo.isSymbolicLink()) {
    if (!(await resolvesInside(depAbsolute, primaryDepReal))) return false;
    if (normalized === depPath) return true;
    const through = join(workspacePath, normalized);
    if ((await lstatOrNull(through)) === null) return false;
    return resolvesInside(through, primaryDepReal);
  }
  if (!depInfo.isDirectory()) return false;
  const below = normalized === depPath ? [] : normalized.slice(depPath.length + 1).split("/");
  if (below.length === 0) {
    let names: string[];
    try {
      names = await readdir(depAbsolute);
    } catch {
      return false;
    }
    if (names.length === 0) return false;
    let sawLink = false;
    for (const name of names) {
      if (name === PLATFORM_MARKER_FILE) continue;
      const child = join(depAbsolute, name);
      const info = await lstatOrNull(child);
      if (info === null) return false;
      if (info.isSymbolicLink()) {
        if (!(await resolvesInside(child, primaryDepReal))) return false;
        sawLink = true;
        continue;
      }
      if (info.isDirectory()) {
        if (!(await isLegacyScopeDir(child, join(primaryDepReal, name)))) return false;
        sawLink = true;
        continue;
      }
      return false;
    }
    return sawLink;
  }
  const [first, second] = below as [string, string?];
  const firstAbsolute = join(depAbsolute, first);
  const firstInfo = await lstatOrNull(firstAbsolute);
  if (firstInfo === null) return false;
  if (firstInfo.isSymbolicLink()) return resolvesInside(firstAbsolute, primaryDepReal);
  if (firstInfo.isDirectory()) {
    if (below.length === 1) {
      return isLegacyScopeDir(firstAbsolute, join(primaryDepReal, first));
    }
    if (second === undefined) return false;
    const secondAbsolute = join(firstAbsolute, second);
    const secondInfo = await lstatOrNull(secondAbsolute);
    if (secondInfo === null || !secondInfo.isSymbolicLink()) return false;
    return resolvesInside(secondAbsolute, primaryDepReal);
  }
  return false;
}

/** Whether the marker at `relativePath` still holds the exact bytes its manifest record digests. */
async function matchesRecordedMarker(
  workspacePath: string,
  relativePath: string,
  record: ProvisionManifestEntry["marker"],
): Promise<boolean> {
  if (record === undefined || record.path !== relativePath) return false;
  const info = await lstatOrNull(join(workspacePath, relativePath));
  if (info === null || !info.isFile()) return false;
  try {
    const bytes = await readFile(join(workspacePath, relativePath));
    return createHash("sha256").update(bytes).digest("hex") === record.sha256.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Legacy fallback marker proof (no manifest to digest against): a regular file holding
 * byte-for-byte the exact marker provisioning would write for the current platform and
 * the primary checkout as source — no tolerance for extra fields, notes or a different
 * platform. Anything else is user content.
 */
async function isFallbackMarker(
  workspacePath: string,
  primaryPath: string | null,
  relativePath: string,
): Promise<boolean> {
  if (primaryPath === null) return false;
  const info = await lstatOrNull(join(workspacePath, relativePath));
  if (info === null || !info.isFile()) return false;
  try {
    const expected = `${JSON.stringify(
      { signature: platformSignature(), source: await realpath(primaryPath) },
      null,
      2,
    )}\n`;
    const bytes = await readFile(join(workspacePath, relativePath));
    return bytes.equals(Buffer.from(expected, "utf8"));
  } catch {
    return false;
  }
}

// Legacy allowlist copies have no structural proof and no recorded digest: they fail
// closed in `isProvisionedInContext` below, including nested copy-walk-excluded
// subtrees (which provisioning never copied in the first place).

/**
 * The primary checkout implied by a worktree's Git common dir, when it is a `.git` directory.
 * Fail-closed: anything unrecognizable yields null (no shared-odd decision).
 */
async function primaryFromCommonDir(
  workspacePath: string,
  runGitFn: typeof runGit,
): Promise<string | null> {
  try {
    const result = await runGitFn(
      workspacePath,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { allowFailure: true },
    );
    if (result.code !== 0) return null;
    const commonDir = result.stdout.trim();
    if (commonDir === "" || basename(commonDir) !== ".git") return null;
    return dirname(commonDir);
  } catch {
    return null;
  }
}

/**
 * Whether the worktree shares the primary checkout's ODD documents: `odd/tasks` must be a
 * symlink whose realpath resolves to the primary checkout's own `odd/tasks`. Any other
 * symlink (a user-created one pointing elsewhere) does not count as shared. This is the one
 * place that decision lives; `listIgnoredPaths` delegates to it.
 */
export async function hasSharedOddTasks(
  workspacePath: string,
  primaryPath?: string | null,
  runGitFn: typeof runGit = runGit,
): Promise<boolean> {
  const tasksPath = join(workspacePath, "odd", "tasks");
  try {
    if (!(await lstat(tasksPath)).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const primary = primaryPath ?? (await primaryFromCommonDir(workspacePath, runGitFn));
  if (primary === null) return false;
  try {
    return (await realpath(tasksPath)) === (await realpath(join(primary, "odd", "tasks")));
  } catch {
    return false;
  }
}

/** The primary checkout inferred from a linked worktree's admin directory, when recognizable. */
function primaryFromAdminDir(adminDir: string | null): string | null {
  if (adminDir === null) return null;
  if (basename(adminDir) === ".git") return dirname(adminDir);
  const commonDir = dirname(dirname(adminDir));
  return basename(commonDir) === ".git" ? dirname(commonDir) : null;
}

interface PredicateContext {
  workspacePath: string;
  config: WorkspaceConfig;
  document: ProvisionManifestDocument | null;
  /** Primary checkout: the structural mirror source for legacy worktrees. */
  mirrorSource: string | null;
  /** Per-entry recorded-digest verdicts, computed once per context. */
  digestCache: Map<string, Promise<boolean>>;
}

async function isProvisionedInContext(rawPath: string, ctx: PredicateContext): Promise<boolean> {
  const normalized = normalizeRelative(rawPath);
  if (normalized === "") return false;
  const segments = normalized.split("/");
  if (segments.includes("..") || segments.includes("")) return false;

  if (ctx.document !== null) {
    // The covering entry is the longest manifest path equal to or containing the path.
    let covering: ProvisionManifestEntry | null = null;
    let coveringPath = "";
    for (const entry of ctx.document.entries) {
      const entryPath = normalizeRelative(entry.path);
      if (normalized !== entryPath && !normalized.startsWith(`${entryPath}/`)) continue;
      if (entryPath.length > coveringPath.length) {
        covering = entry;
        coveringPath = entryPath;
      }
    }
    if (covering === null) return false;
    if (covering.strategy === "copy") {
      if (normalized !== coveringPath) return false;
      return matchesRecordedDigest(ctx.workspacePath, covering, ctx.digestCache);
    }
    if (normalized === `${coveringPath}/${PLATFORM_MARKER_FILE}`) {
      // The marker stays covered by the entry digest (an edited marker changes the
      // tree digest) and must additionally reproduce its recorded marker digest; a
      // missing marker record fails closed.
      return (
        (await matchesRecordedDigest(ctx.workspacePath, covering, ctx.digestCache)) &&
        (await matchesRecordedMarker(ctx.workspacePath, normalized, covering.marker))
      );
    }
    return matchesRecordedDigest(ctx.workspacePath, covering, ctx.digestCache);
  }

  // Legacy worktrees (no recorded manifest): structural proof only, fail closed.
  if (isCopyWalkExcluded(normalized, ctx.config.provisioning.allowlist ?? [])) return false;
  const dependencyDirs = configuredDependencyDirs(ctx.config);
  const depIndex = segments.findIndex((segment) => dependencyDirs.has(segment));
  if (depIndex !== -1) {
    const depPath = segments.slice(0, depIndex + 1).join("/");
    if (normalized === `${depPath}/${PLATFORM_MARKER_FILE}`) {
      // The marker inside a provisioned dependency dir: exact provisioning bytes only.
      if (!(await isRealDirectoryIn(ctx.workspacePath, depPath))) return false;
      return isFallbackMarker(ctx.workspacePath, ctx.mirrorSource, normalized);
    }
    return isLegacySymlinkedDep(ctx.workspacePath, ctx.mirrorSource, depPath, normalized);
  }
  // Allowlist copies without a recorded digest fail closed: byte comparison against
  // the live primary is not provenance, and no structural shape distinguishes a
  // legacy copy from user content.
  return false;
}

async function predicateContext(
  workspace: ProvisionedArtifactWorkspace,
  config: WorkspaceConfig,
  options?: NonProvisionedIgnoredPathsOptions,
): Promise<PredicateContext> {
  const adminDir = await adminDirFor(workspace);
  const document = adminDir === null ? null : await readProvisionManifestDocument(adminDir);
  const mirrorSource =
    options?.primaryPath ?? workspace.primaryPath ?? primaryFromAdminDir(adminDir);
  return { workspacePath: workspace.path, config, document, mirrorSource, digestCache: new Map() };
}

/** Whether `path` was provisioned into this worktree (manifest first, configuration fallback). */
export async function isProvisionedArtifactForWorkspace(
  path: string,
  workspace: ProvisionedArtifactWorkspace,
  config: WorkspaceConfig,
  options?: NonProvisionedIgnoredPathsOptions,
): Promise<boolean> {
  const ctx = await predicateContext(workspace, config, options);
  return isProvisionedInContext(path, ctx);
}

/** The ignored paths that provisioning did not put there: real user content. */
export async function nonProvisionedIgnoredPaths(
  paths: readonly string[],
  workspace: ProvisionedArtifactWorkspace,
  config: WorkspaceConfig,
  options?: NonProvisionedIgnoredPathsOptions,
): Promise<string[]> {
  const ctx = await predicateContext(workspace, config, options);
  const kept: string[] = [];
  for (const path of paths) {
    if (!(await isProvisionedInContext(path, ctx))) kept.push(path);
  }
  return kept;
}
