/**
 * Workspace directory layout (PRD 4.3 "Workspace directory layout and provenance").
 *
 *   identified:  <parent>/.pi-worktrees/<project>/<slug>-<short-id>
 *   child:       <parent>/.pi-worktrees/<project>/.workers/<id>
 *
 * Every worktree of a project lives under one directory named after it, apart from the project's
 * own checkout; delegated worker children sit in a `.workers` directory inside it. `<parent>` is
 * the directory that holds the primary checkout, and `.pi-worktrees` is
 * `WorkspaceConfig.layout.root` (absolute, or relative to `<parent>`). Existing child records keep
 * their recorded path; this only computes new paths. Nothing here touches the filesystem.
 */

import { basename, dirname, join, resolve } from "node:path";
import type { WorkspaceConfig } from "../config.ts";
import { requireSegment } from "./slug.ts";

export interface LayoutConfig {
  layout: WorkspaceConfig["layout"];
}

/** The directory that holds every worktree of the project whose primary checkout is `primaryPath`. */
function projectRoot(primaryPath: string, cfg: LayoutConfig): string {
  return join(resolve(dirname(primaryPath), cfg.layout.root), basename(primaryPath));
}

export function identifiedPath(
  primaryPath: string,
  slug: string,
  shortId: string,
  cfg: LayoutConfig,
): string {
  const slugSegment = requireSegment(slug, "slug");
  const id = requireSegment(shortId, "short id");
  return join(projectRoot(primaryPath, cfg), `${slugSegment}-${id}`);
}

export function childPath(primaryPath: string, id: string, cfg: LayoutConfig): string {
  const childId = requireSegment(id, "worktree id");
  return join(projectRoot(primaryPath, cfg), ".workers", childId);
}
