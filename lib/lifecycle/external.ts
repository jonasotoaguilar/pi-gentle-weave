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
import { canonicalPath, lifecycleEnv, requireRepository } from "./env.ts";
import { adoptExternalWorktree } from "./reconcile.ts";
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
  /** The parent: a registered workspace, or one registered now for this delegation. */
  | { kind: "workspace"; workspace: WorkspaceRecord; registered: boolean }
  /** The launch names the protected primary checkout, where integration is never allowed. */
  | { kind: "primary"; path: string }
  /** The launch names a path that is not a worktree of this clone: upstream restricts the field. */
  | { kind: "foreign"; path: string }
  /** No launch field and no bound workspace: the caller keeps its fail-closed behavior. */
  | { kind: "unbound" };

/**
 * Resolve the worktree a child workspace is born from.
 *
 * Existing state is only read, except for one deliberate side effect: an unmanaged worktree of
 * the same clone is registered as an external workspace, idempotently, so the child can be created
 * from it and its changes integrated back into it.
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
    return session === null
      ? { kind: "unbound" }
      : { kind: "workspace", workspace: session, registered: true };
  }

  const repository = requireRepository(env, options.repositoryId);
  const target = await canonicalPath(workspaceRoot);
  if (target === (await canonicalPath(repository.primaryPath))) {
    return { kind: "primary", path: target };
  }

  const managed = await managedWorkspace(env, repository.id, workspaceRoot, target);
  if (managed !== null) return { kind: "workspace", workspace: managed, registered: true };

  const worktrees = await env.git.listWorktrees(repository.primaryPath);
  const entry = worktrees.find(
    (candidate) =>
      !candidate.bare && (candidate.path === target || candidate.path === workspaceRoot),
  );
  // A path that is not a worktree of this clone belongs to nobody here: upstream restricts the
  // field itself and rejects it, so the launch is left exactly as the model wrote it.
  if (entry === undefined) return { kind: "foreign", path: workspaceRoot };
  // The main worktree is the primary checkout under another spelling: it stays protected.
  if (entry.adminDir === null) return { kind: "primary", path: entry.path };

  const registered = await adoptExternalWorktree({
    ...options,
    repoPath: repository.primaryPath,
    path: entry.path,
  });
  return { kind: "workspace", workspace: registered, registered: false };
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
