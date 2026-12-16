/**
 * Workspace provisioning: prepare a freshly created workspace directory with tracked source
 * (materialized by the caller), explicitly allowlisted local configuration and dependencies under a
 * chosen reuse strategy. Package download caches and code indexes are never copied here; a code
 * index is provided by the optional adapter in `../indexadapter`.
 */

import { mkdir, realpath } from "node:fs/promises";
import { copyAllowlisted, DEFAULT_PROVISIONING_ALLOWLIST } from "./allowlist.ts";
import {
  DEFAULT_PROVISIONING_DEPENDENCY_DIRS,
  discoverDependencyDirs,
  validateDependencyDirs,
} from "./dependency-dirs.ts";
import { provisionDependencyDir } from "./node-modules.ts";
import type { NodeModulesStrategy, ProvisionManifestEntry } from "./types.ts";

export { DEFAULT_PROVISIONING_ALLOWLIST } from "./allowlist.ts";
export {
  DEFAULT_PROVISIONING_DEPENDENCY_DIRS,
  discoverDependencyDirs,
  isSafeDependencyDirBasename,
  validateDependencyDirs,
} from "./dependency-dirs.ts";
export type { ProvisionErrorCode } from "./errors.ts";
export { ProvisionError } from "./errors.ts";
export type { ReuseValidation } from "./node-modules.ts";
export {
  PLATFORM_MARKER_FILE,
  platformSignature,
  provisionDependencyDir,
  provisionNodeModules,
  validateDependencyReuse,
  validateNodeModulesReuse,
} from "./node-modules.ts";
export type { NodeModulesStrategy, ProvisionManifestEntry } from "./types.ts";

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

  manifest.sort(comparePath);
  const bytesCopied = manifest.reduce((total, entry) => total + (entry.bytes ?? 0), 0);
  return { manifest, bytesCopied };
}
