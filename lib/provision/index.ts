/**
 * Workspace provisioning: prepare a freshly created workspace directory with tracked source
 * (materialized by the caller), explicitly allowlisted local configuration and dependencies under a
 * chosen reuse strategy. Package download caches and code indexes are never copied here; a code
 * index is provided by the optional adapter in `../indexadapter`.
 */

import { lstat, mkdir, realpath, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { copyAllowlisted, DEFAULT_PROVISIONING_ALLOWLIST } from "./allowlist.ts";
import {
  DEFAULT_PROVISIONING_DEPENDENCY_DIRS,
  discoverDependencyDirs,
  validateDependencyDirs,
} from "./dependency-dirs.ts";
import { ensureProvisionedPathsExcluded, type ProvisionedPath } from "./git-safety.ts";
import { provisionDependencyDir } from "./node-modules.ts";
import type { NodeModulesStrategy, ProvisionManifestEntry } from "./types.ts";

export type { ProvisionManifestDocument } from "../git/identity.ts";
export {
  PROVISION_MANIFEST_FILE,
  PROVISION_MANIFEST_VERSION,
  readProvisionManifest,
  readProvisionManifestDocument,
  writeProvisionManifest,
} from "../git/identity.ts";
export { DEFAULT_PROVISIONING_ALLOWLIST } from "./allowlist.ts";
export type {
  NonProvisionedIgnoredPathsOptions,
  ProvisionedArtifactOptions,
  ProvisionedArtifactWorkspace,
} from "./artifacts.ts";
export {
  hasSharedOddTasks,
  isProvisionedArtifact,
  isProvisionedArtifactForWorkspace,
  loadProvisionManifest,
  loadProvisionManifestDocument,
  matchesProvisioningConfiguration,
  nonProvisionedIgnoredPaths,
} from "./artifacts.ts";
export {
  DEFAULT_PROVISIONING_DEPENDENCY_DIRS,
  discoverDependencyDirs,
  isSafeDependencyDirBasename,
  validateDependencyDirs,
} from "./dependency-dirs.ts";
export { computeCopyDigest, computeTreeDigest } from "./digest.ts";
export type { ProvisionErrorCode } from "./errors.ts";
export { ProvisionError } from "./errors.ts";
export type { ProvisionedPath } from "./git-safety.ts";
export {
  anchoredExcludeRule,
  ensureProvisionedPathsExcluded,
  PROVISIONED_EXCLUDE_MARKER,
} from "./git-safety.ts";
export type { ReuseValidation } from "./node-modules.ts";
export {
  PLATFORM_MARKER_FILE,
  platformSignature,
  provisionDependencyDir,
  provisionNodeModules,
  validateDependencyReuse,
  validateNodeModulesReuse,
} from "./node-modules.ts";
export type {
  NodeModulesStrategy,
  ProvisionManifestEntry,
  ProvisionMarkerRecord,
} from "./types.ts";

export interface ProvisionOptions {
  /** Checkout the workspace is provisioned from (usually the immediate parent). */
  sourcePath: string;
  /** Freshly created workspace directory. */
  workspacePath: string;
  /**
   * Materialize tracked source and eligible untracked source. The caller owns Git (snapshots);
   * provisioning never reimplements it.
   */
  materialize?: () => void | Promise<void>;
  /** Repository-relative ignored files/globs, from `config.provisioning.allowlist`. */
  allowlist?: readonly string[];
  /**
   * Baseline names of ignored dependency directories auto-detected at any depth, from
   * `config.provisioning.dependencyDirs`. Defaults to the built-in multi-language list.
   */
  dependencyDirs?: readonly string[] | undefined;
  /** Dependency strategy, from `config.provisioning.nodeModules`. Defaults to `symlink`. */
  nodeModules?: NodeModulesStrategy;
  /** Platform/ABI signature recorded in the dependency tree; defaults to the running Node. */
  platform?: string;
}

export interface ProvisionResult {
  /** Deterministic, path-sorted manifest of what provisioning created. */
  manifest: ProvisionManifestEntry[];
  /** Total bytes copied (symlink reuse copies none). */
  bytesCopied: number;
}

/**
 * Best-effort removal of provisioned paths created by this call after the Git-exclude guard
 * fails, in reverse creation order. `provisionedPaths` only ever holds manifest entries, which
 * are paths this call created (pre-existing destinations are skipped upstream and never enter
 * the manifest), so pre-existing workspace content is preserved. A top-level symlink is
 * unlinked itself, never followed into its target.
 */
async function rollbackProvisionedPaths(
  workspaceRoot: string,
  provisionedPaths: readonly ProvisionedPath[],
): Promise<void> {
  for (const provisioned of [...provisionedPaths].reverse()) {
    const target = join(workspaceRoot, provisioned.path);
    const info = await lstat(target).catch(() => null);
    if (info === null) continue;
    try {
      if (info.isSymbolicLink() || !info.isDirectory()) {
        await unlink(target);
      } else {
        await rm(target, { recursive: true, force: true });
      }
    } catch {
      // Best effort: the original guard failure must be reported, not masked by rollback.
    }
  }
}

function comparePath(left: ProvisionManifestEntry, right: ProvisionManifestEntry): number {
  if (left.path < right.path) return -1;
  if (left.path > right.path) return 1;
  return 0;
}

/**
 * Provision `options.workspacePath` from `options.sourcePath`.
 *
 * Only allowlisted local configuration is copied; every entry must stay inside the source checkout.
 * The returned manifest is sorted by path so callers can exclude provisioning artifacts from
 * reconciliation deterministically.
 */
export async function provisionWorkspace(options: ProvisionOptions): Promise<ProvisionResult> {
  await mkdir(options.workspacePath, { recursive: true });
  const sourceRoot = await realpath(options.sourcePath);
  const workspaceRoot = await realpath(options.workspacePath);

  if (options.materialize) await options.materialize();

  const dependencyDirs = validateDependencyDirs(
    options.dependencyDirs ?? DEFAULT_PROVISIONING_DEPENDENCY_DIRS,
  );
  const manifest = await copyAllowlisted(
    sourceRoot,
    workspaceRoot,
    options.allowlist ?? DEFAULT_PROVISIONING_ALLOWLIST,
  );
  const strategy = options.nodeModules ?? "symlink";
  for (const relativeDir of await discoverDependencyDirs(sourceRoot, dependencyDirs)) {
    const entry = await provisionDependencyDir(
      sourceRoot,
      workspaceRoot,
      relativeDir,
      strategy,
      options.platform,
    );
    if (entry) manifest.push(entry);
  }

  // Git safety: provisioned dependency dirs are real dirs holding entry/source symlinks, and
  // allowlist copies are regular files (a symlinked source is dereferenced, never recreated as
  // a link). Any of these that Git does not already ignore would show as untracked and stage
  // under `git add -A`, so guard each created path now: already-ignored paths touch no exclude
  // file; the rest gain one marked, idempotent rule in the common `info/exclude`. Plain
  // (non-Git) workspaces are skipped; tracked files are unaffected by ignore rules.
  const provisionedPaths: ProvisionedPath[] = [];
  for (const entry of manifest) {
    if (entry.strategy !== "copy") {
      provisionedPaths.push({ path: entry.path, kind: "dir" });
      continue;
    }
    const info = await lstat(join(workspaceRoot, entry.path)).catch(() => null);
    if (info?.isSymbolicLink()) provisionedPaths.push({ path: entry.path, kind: "path" });
  }
  try {
    await ensureProvisionedPathsExcluded(workspaceRoot, provisionedPaths);
  } catch (error) {
    // Fail closed with no stageable leftovers: a project/global negation can override the
    // local exclude rule and leave created dirs/symlinks visible to `git add -A`, so roll
    // back every path this call created before rethrowing the guard failure.
    await rollbackProvisionedPaths(workspaceRoot, provisionedPaths);
    throw error;
  }

  manifest.sort(comparePath);
  const bytesCopied = manifest.reduce((total, entry) => total + (entry.bytes ?? 0), 0);
  return { manifest, bytesCopied };
}
