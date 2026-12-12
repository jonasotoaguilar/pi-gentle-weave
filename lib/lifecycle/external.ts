/**
 * Delegation parent resolution (PRD sections 4.1 and 5).
 *
 * A delegated child is born from the worktree its launch names in `workspace_root`, or from the
 * session's worktree when the launch names none; the integration target is always the worktree the
 * child was born from. A worktree of the same clone that no workspace owns yet is registered
 * implicitly and only for delegation: it keeps the `external` provenance, so the managed
 * operations (rename, relocation, archive, removal, cleanup) keep excluding it.
 */

import type { RepositoryId, WorkspaceId, WorkspaceRecord } from "../types.ts";
import {
  canonicalPath,
  directoryExists,
  lifecycleEnv,
  livenessReasons,
  requireRepository,
} from "./env.ts";
import type { LifecycleContext } from "./types.ts";

/** Input of delegation parent resolution. */
export interface DelegationParentOptions extends LifecycleContext {
  /** Repository of the session that issues the launch. */
  repositoryId: RepositoryId;
  /** Workspace the session is bound to; null when the session is unbound. */
  sessionWorkspaceId: WorkspaceId | null;
  /** The launch's own working-directory field; null when it carries none. */
  workspaceRoot: string | null;
}

/** Where a delegated child is born from. */
export type DelegationParent =
  /** The parent is a registered managed workspace of this repository. */
  | { kind: "workspace"; workspace: WorkspaceRecord }
  /**
   * The named path belongs to a registered workspace that is not live (archived, missing, or its
   * directory is gone), so no child is born from it and nothing is registered on its behalf.
   */
  | { kind: "retired"; workspace: WorkspaceRecord; reasons: readonly string[] }
  /**
   * The named path is an unmanaged worktree of this clone. It is a pure descriptor: the caller
   * registers it when it actually prepares a child, so resolution never writes to the registry.
   */
  | { kind: "external"; path: string; repositoryPath: string }
  /** The launch names the protected primary checkout, where integration is never allowed. */
  | { kind: "primary"; path: string }
  /**
   * The named path is a worktree of this clone that is no longer a directory: no child can be born
   * from it, and nothing is registered on its behalf.
   */
  | { kind: "notDirectory"; path: string }
  /** The launch names a path that is not a worktree of this clone: upstream restricts the field. */
  | { kind: "foreign"; path: string }
  /** No launch field and no bound workspace: the caller keeps its fail-closed behavior. */
  | { kind: "unbound" };

/** A parent ready to be prepared: a registered workspace, or a worktree still to be registered. */
export type ParentRef =
  | { kind: "record"; workspace: WorkspaceRecord }
  /**
   * An unmanaged worktree, with the primary checkout of the repository that was resolved for it:
   * registering it must never fall back to a session-start snapshot of the repository path.
   */
  | { kind: "external"; path: string; repositoryPath: string };

/**
 * Resolve the worktree a child workspace is born from.
 *
 * Existing state is only read: an unmanaged worktree of the same clone is reported as an external
 * descriptor, and the caller registers it once the launch it belongs to is actually prepared, so a
 * launch that is refused later leaves the registry untouched.
 */
export async function resolveDelegationParent(
  options: DelegationParentOptions,
): Promise<DelegationParent> {
  const env = lifecycleEnv(options);
  const workspaceRoot = options.workspaceRoot?.trim() ?? "";
  if (workspaceRoot === "") {
    const session =
      options.sessionWorkspaceId === null
        ? null
        : env.registry.workspaces.get(options.sessionWorkspaceId);
    if (session === null) return { kind: "unbound" };
    // A session workspace that stopped being live is no parent either: the same rule holds for
    // both branches, so an archived or missing workspace is never reported as usable here.
    const isDirectory = await directoryExists(session.path);
    // The record's own path is the one just checked.
    const reasons = livenessReasons(session, () => isDirectory);
    if (reasons.length > 0) return { kind: "retired", workspace: session, reasons };
    return { kind: "workspace", workspace: session };
  }

  const repository = requireRepository(env, options.repositoryId);
  const target = await canonicalPath(workspaceRoot);
  if (target === (await canonicalPath(repository.primaryPath))) {
    return { kind: "primary", path: target };
  }

  const managed = await managedWorkspace(env, repository.id, workspaceRoot, target);
  if (managed !== null) {
    // A record that exists but is not live (archived, missing, or gone from disk) is a recovery
    // case, never a parent: it is refused before adoption can register its path as external.
    const isDirectory = await directoryExists(managed.path);
    // The record's own path is the one just checked.
    const reasons = livenessReasons(managed, () => isDirectory);
    if (reasons.length > 0) return { kind: "retired", workspace: managed, reasons };
    return { kind: "workspace", workspace: managed };
  }
  const worktrees = await env.git.listWorktrees(repository.primaryPath);
  const entry = worktrees.find(
    (candidate) =>
      !candidate.bare && (candidate.path === target || candidate.path === workspaceRoot),
  );
  // A path that is not a worktree of this clone belongs to nobody here: upstream restricts the
  // field itself and rejects it, so the launch is left exactly as the model wrote it.
  if (entry === undefined) return { kind: "foreign", path: workspaceRoot };
  // A worktree whose directory was replaced by a file, or that sits below one, can hold no child.
  // Its administrative directory is unreadable in that state, so the decision is made on the path
  // itself, before Git's view of the administrative directory is trusted.
  if (!(await directoryExists(entry.path))) return { kind: "notDirectory", path: entry.path };
  // The main worktree is the primary checkout under another spelling: it stays protected.
  if (entry.adminDir === null) return { kind: "primary", path: entry.path };

  // Registered by the caller for the child it prepares, never here.
  return { kind: "external", path: entry.path, repositoryPath: repository.primaryPath };
}

/** Registered workspace of this repository that already occupies the named path. */
async function managedWorkspace(
  env: ReturnType<typeof lifecycleEnv>,
  repositoryId: RepositoryId,
  path: string,
  target: string,
): Promise<WorkspaceRecord | null> {
  for (const workspace of env.registry.workspaces.list({ repositoryId })) {
    if (workspace.path === path || (await canonicalPath(workspace.path)) === target) {
      return workspace;
    }
  }
  return null;
}
