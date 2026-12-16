/** Provisioning resource policies and the manifest returned to callers. */

/** How a dependency tree was made available to a workspace. */
export type NodeModulesStrategy = "private" | "clone" | "symlink";

/**
 * One provisioned resource. `path` is workspace-relative (POSIX separators) and entries are sorted,
 * so the manifest is deterministic and can be reused to exclude provisioning artifacts from
 * reconciliation.
 */
export interface ProvisionManifestEntry {
  /** `copy` for allowlisted local configuration, otherwise the dependency-dir strategy used. */
  strategy: "copy" | NodeModulesStrategy;
  path: string;
  /** Bytes copied (absent for symlink reuse, which copies no data). */
  bytes?: number;
}
