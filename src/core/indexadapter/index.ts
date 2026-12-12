/**
 * Optional code-index adapter contract and preparation policy (PRD section 9).
 *
 * There is no hard dependency on an indexing tool: the default registry is empty and callers pass a
 * concrete adapter. A live mutable database is never copied blindly; the adapter must export a
 * consistent copy and validate its schema/tool version before the child may reuse it.
 */

import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface IncrementalSyncResult {
  added: number;
  removed: number;
}

export type IndexCompatibility = { compatible: true } | { compatible: false; reason: string };

/** Contract implemented by optional indexing tools. */
export interface CodeIndexAdapter {
  /** Stable adapter name recorded in diagnostics. */
  name: string;
  /** Whether `path` holds an index this adapter can read. */
  detect(path: string): boolean | Promise<boolean>;
  /**
   * Export a consistent (backup/quiescent) copy of the index rooted at `path` into `dest`.
   * Implementations must never hand over a live mutable database.
   */
  exportConsistent(path: string, dest: string): void | Promise<void>;
  /** Bring an exported index in `path` up to date with the parent's changes. */
  incrementalSync(path: string): IncrementalSyncResult | Promise<IncrementalSyncResult>;
  /** Validate schema and tool version of an exported index. */
  validate?(path: string): IndexCompatibility | Promise<IndexCompatibility>;
}

export type PrepareIndexResult =
  | { status: "absent" }
  | { status: "exported"; adapter: string; path: string }
  | { status: "rebuild_required"; reason: string };

/** Marker written by `invalidateAfterReconcile`; a parent index carrying it must not be reused. */
export const INDEX_STALE_MARKER = ".pi-workspaces-index-stale";

/** No indexing tool is bundled or assumed. */
export const defaultIndexAdapters: readonly CodeIndexAdapter[] = [];

/** First adapter in `adapters` that recognizes `path`, or `undefined`. */
export async function detectAdapter(
  adapters: readonly CodeIndexAdapter[],
  path: string,
): Promise<CodeIndexAdapter | undefined> {
  for (const adapter of adapters) {
    if (await adapter.detect(path)) return adapter;
  }
  return undefined;
}

async function isIndexDetected(adapter: CodeIndexAdapter, path: string): Promise<boolean> {
  try {
    return await adapter.detect(path);
  } catch {
    return false;
  }
}

/**
 * Prepare a private index in `childPath` from `parentPath`.
 *
 * Returns `absent` when no adapter is configured or the adapter does not detect an index. Returns
 * `rebuild_required` when the parent index is stale, incompatible or cannot be exported
 * consistently; callers then rebuild in the child instead of trusting a partial copy.
 */
export async function prepareIndex(
  adapter: CodeIndexAdapter | undefined,
  parentPath: string,
  childPath: string,
): Promise<PrepareIndexResult> {
  if (!adapter) return { status: "absent" };
  if (!(await isIndexDetected(adapter, parentPath))) return { status: "absent" };
  if (await fileExists(join(parentPath, INDEX_STALE_MARKER))) {
    return {
      status: "rebuild_required",
      reason: "parent index was invalidated after reconciliation; rebuild required",
    };
  }

  try {
    await adapter.exportConsistent(parentPath, childPath);
  } catch (error) {
    return {
      status: "rebuild_required",
      reason: `export failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (adapter.validate) {
    try {
      const compatibility = await adapter.validate(childPath);
      if (!compatibility.compatible) {
        return { status: "rebuild_required", reason: compatibility.reason };
      }
    } catch (error) {
      return {
        status: "rebuild_required",
        reason: `validation failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  try {
    await adapter.incrementalSync(childPath);
  } catch (error) {
    return {
      status: "rebuild_required",
      reason: `incremental sync failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  return { status: "exported", adapter: adapter.name, path: childPath };
}

/**
 * Mark the parent index stale after reconciliation. Returns `true` when a parent index existed and
 * must be rebuilt before reuse. Nothing is deleted here; the next `prepareIndex` refuses the stale
 * index instead of exporting it.
 */
export async function invalidateAfterReconcile(
  adapter: CodeIndexAdapter | undefined,
  parentPath: string,
): Promise<boolean> {
  if (!adapter) return false;
  if (!(await isIndexDetected(adapter, parentPath))) return false;
  await mkdir(parentPath, { recursive: true });
  await writeFile(
    join(parentPath, INDEX_STALE_MARKER),
    `${JSON.stringify({ adapter: adapter.name, invalidatedAt: Date.now() })}\n`,
  );
  return true;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
