/**
 * Workspace directory layout (PRD 4.3 "Workspace directory layout and provenance").
 *
 *   provisional: <parent>/.pi-worktrees/<project>-<short-id>
 *   identified:  <parent>/<project>-worktrees/<slug>-<short-id>
 *   child:       <parent>/.pi-worktrees/.children/<project>-<id>
 *
 * Defaults come from `WorkspaceConfig.layout`; nothing here touches the filesystem.
 */

import { basename, dirname, join } from "node:path";
import type { WorkspaceConfig } from "../config.ts";
import { requireSegment } from "./slug.ts";

export interface LayoutConfig {
  layout: WorkspaceConfig["layout"];
}

export function provisionalPath(primaryPath: string, shortId: string, cfg: LayoutConfig): string {
  const id = requireSegment(shortId, "short id");
  return join(dirname(primaryPath), cfg.layout.provisionalDir, `${basename(primaryPath)}-${id}`);
}

export function identifiedPath(
  primaryPath: string,
  slug: string,
  shortId: string,
  cfg: LayoutConfig,
): string {
  const slugSegment = requireSegment(slug, "slug");
  const id = requireSegment(shortId, "short id");
  return join(
    dirname(primaryPath),
    `${basename(primaryPath)}${cfg.layout.identifiedDirSuffix}`,
    `${slugSegment}-${id}`,
  );
}

export function childPath(primaryPath: string, id: string, cfg: LayoutConfig): string {
  const childId = requireSegment(id, "worktree id");
  return join(dirname(primaryPath), cfg.layout.childRoot, `${basename(primaryPath)}-${childId}`);
}
