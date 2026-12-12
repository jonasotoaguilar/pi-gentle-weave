/**
 * User-facing wiring of the archived-workspace restore (PRD 4.5).
 *
 * The restore itself is the core `restoreArchivedWorkspace`: it revives the recorded branch and
 * recovery revision, never "latest main", refuses every unsafe state with a code and a reason,
 * and never deletes or overwrites anything. This module only adapts it to the command and the
 * `/workspace` manager, turning every failure into a readable message instead of a thrown error.
 */

import type { Registry } from "../core/registry/index.ts";
import { type RestoreResult, restoreArchivedWorkspace } from "../core/session/index.ts";
import type { RepositoryId, WorkspaceId, WorkspaceRecord } from "../core/types.ts";
import type { NoticeKind } from "./api.ts";
import type { RuntimeState } from "./runtime.ts";

/** An archived workspace as the restore will revive it. */
export interface RestoreCandidate {
  workspace: WorkspaceRecord;
  /** Preserved branch, or null for a detached workspace. */
  branch: string | null;
  /** Recovery revision the restore uses; null when only a branch was recorded. */
  revision: string | null;
}

export interface RestoreOutcome {
  ok: boolean;
  kind: NoticeKind;
  message: string;
}

function workspaceScope(workspaceId: WorkspaceId): string {
  return `workspace:${workspaceId}`;
}

/** The revision a restore will use: the record's own, else the last tombstone's. */
function recordedRevision(registry: Registry, workspace: WorkspaceRecord): string | null {
  if (workspace.recoveryRevision !== null) return workspace.recoveryRevision;
  const payload = registry.journal
    .list({ scope: workspaceScope(workspace.id), operation: "workspace_tombstone" })
    .at(-1)?.payload;
  if (payload === null || typeof payload !== "object") return null;
  const revision = (payload as { recoveryRevision?: unknown }).recoveryRevision;
  return typeof revision === "string" ? revision : null;
}

/** Archived root workspaces of this repository, most recent activity first. */
export function archivedRestoreCandidates(
  registry: Registry,
  repositoryId: RepositoryId,
): RestoreCandidate[] {
  return registry.workspaces
    .list({ repositoryId, kind: "root" })
    .filter((workspace) => workspace.lifecycle === "archived")
    .sort((left, right) => right.lastActivityAt - left.lastActivityAt)
    .map((workspace) => ({
      workspace,
      branch: workspace.branch,
      revision: recordedRevision(registry, workspace),
    }));
}

/** A root workspace of this repository by id or display name (exact, then case-insensitive). */
export function findRootWorkspace(
  registry: Registry,
  repositoryId: RepositoryId,
  reference: string,
): WorkspaceRecord | null {
  const workspaces = registry.workspaces.list({ repositoryId, kind: "root" });
  const exact = workspaces.find(
    (workspace) => workspace.id === reference || workspace.displayName === reference,
  );
  if (exact !== undefined) return exact;
  const lower = reference.toLowerCase();
  return workspaces.find((workspace) => workspace.displayName.toLowerCase() === lower) ?? null;
}

function branchLabel(branch: string | null): string {
  return branch === null || branch === "" ? "detached" : branch;
}

/** One readable message for a restore result; a refusal keeps its code and its guidance. */
export function describeRestore(result: RestoreResult): RestoreOutcome {
  if (result.restored) {
    return {
      ok: true,
      kind: "info",
      message: `pi-workspaces: restored workspace ${result.workspace.displayName} at ${result.workspace.path} (branch ${branchLabel(result.workspace.branch)}). Its branch, sessions, ODD metadata and conversation associations are preserved.`,
    };
  }
  const guidance = result.continueElsewhere === null ? "" : ` ${result.continueElsewhere.detail}`;
  return {
    ok: false,
    kind: "warning",
    message: `pi-workspaces: the workspace was not restored (${result.code}): ${result.reason}. Nothing was deleted.${guidance}`,
  };
}

/**
 * Restore through the runtime state, so the operation uses the session's lock directory and its
 * effective configuration: `config.debug` therefore reaches the opt-in debug log like every
 * other lifecycle operation.
 */
export async function restoreWorkspace(
  state: RuntimeState,
  workspaceId: WorkspaceId,
): Promise<RestoreOutcome> {
  if (state.registry === null || state.repository === null) {
    return {
      ok: false,
      kind: "warning",
      message:
        "pi-workspaces: workspace state is unavailable for this session, so nothing was restored.",
    };
  }
  try {
    return describeRestore(
      await restoreArchivedWorkspace({
        workspaceId,
        repoPath: state.repository.primaryPath,
        registry: state.registry,
        config: state.config,
        lockDir: state.stateDir,
      }),
    );
  } catch (error) {
    return {
      ok: false,
      kind: "error",
      message: `pi-workspaces: could not restore workspace ${workspaceId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}
