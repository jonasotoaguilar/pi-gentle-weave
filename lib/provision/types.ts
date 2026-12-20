/** Provisioning resource policies and the manifest returned to callers. */

/** How a dependency tree was made available to a workspace. */
export type NodeModulesStrategy = "private" | "clone" | "symlink";

/**
 * The provisioning-generated platform marker of a dependency-dir entry, recorded at provision
 * time so later checks can prove the marker still holds the exact bytes provisioning wrote
 * (its name alone proves nothing: anyone can write or replace that filename).
 */
export interface ProvisionMarkerRecord {
  /** Workspace-relative POSIX path of the marker file. */
  path: string;
  /** Hex sha256 of the marker bytes provisioning wrote. */
  sha256: string;
}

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
  /**
   * Hex sha256 of what provisioning actually wrote, computed while provisioning wrote it:
   * the copied file bytes for `copy`; otherwise a tree digest of the materialized directory
   * (see `./digest.ts`). Verification recomputes this from the worktree alone — never from
   * the current source — and an entry without a digest fails closed.
   */
  digest?: string;
  /**
   * For dependency-dir entries: the platform marker provisioning generated inside the entry
   * and its sha256 at provision time. Absent on entries recorded before markers were digested;
   * a marker path under such an entry fails closed.
   */
  marker?: ProvisionMarkerRecord;
}
