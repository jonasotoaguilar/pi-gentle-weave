import type {
  RepositoryRecord,
  SessionAssociation,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import { isActiveChild, structuralBlockers, UNSETTLED_INTEGRATION_STATUSES } from "./blockers.ts";
import { discardOutstandingIntegrations, removeChildWorkspaceLocked } from "./child-removal.ts";
import {
  acquireLocks,
  canonicalPath,
  errorMessage,
  headRevision,
  type LifecycleEnv,
  lifecycleEnv,
  pathExists,
  releaseAll,
  requireRepository,
  requireWorkspace,
  workspaceScope,
} from "./env.ts";
import { LifecycleError, WorkspaceBlockedError, type WorkspaceBlocker } from "./errors.ts";
import { type GitOps, gitOps } from "./gitops.ts";
import type {
  ArchiveOptions,
  DiscardedState,
  RemovalResult,
  RemoveOptions,
  TombstoneRecord,
  WorkspaceOptions,
} from "./types.ts";
import { collectWorkState, discardWorktreeState, type WorkState } from "./workstate.ts";

/** Loss report of closing or force-closing one workspace (S4/S14). */
export interface WorkspaceLossReport {
  workspaceId: WorkspaceId;
  displayName: string;
  path: string;
  branch: string | null;
  readable: boolean;
  dirty: boolean;
  untracked: boolean;
  conflicted: boolean;
  /** Distinct tracked/untracked/conflicted paths that would be discarded. */
  dirtyFiles: number;
  /** Alias of `dirtyFiles`, kept for callers that name the loss as a count. */
  dirtyCount: number;
  untrackedFiles: number;
  /** Alias of `untrackedFiles`. */
  untrackedCount: number;
  modifiedFiles: number;
  conflictedFiles: number;
  paths: string[];
  notBackedUpFiles: number;
  notBackedUp: string[];
  /** Commits reachable from HEAD but not from the workspace base; -1 when unknown. */
  uniqueCommits: number;
  isolatedChildren: number;
  isolatedChildIds: WorkspaceId[];
  pendingIntegrations: number;
  pendingIntegrationIds: string[];
  hasLoss: boolean;
}

export interface InspectWorkspaceLossInput {
  registry: LifecycleEnv["registry"];
  workspaceId: WorkspaceId;
  git?: Partial<GitOps>;
}

function activeChildren(
  registry: LifecycleEnv["registry"],
  workspace: WorkspaceRecord,
): WorkspaceRecord[] {
  return registry.workspaces
    .list({ repositoryId: workspace.repositoryId, parentWorkspaceId: workspace.id })
    .filter(isActiveChild);
}

async function countRepositoryPaths(
  git: GitOps,
  cwd: string,
  args: readonly string[],
): Promise<number> {
  try {
    const result = await git.runGit(cwd, args, { allowFailure: true });
    if (result.code !== 0) return 0;
    return result.stdout.split("\0").filter((part) => part !== "").length;
  } catch {
    return 0;
  }
}

/** Read-only loss report: dirty/untracked files, unique commits, isolated children, integrations. */
export async function inspectWorkspaceLoss(
  input: InspectWorkspaceLossInput,
): Promise<WorkspaceLossReport> {
  const workspace = input.registry.workspaces.get(input.workspaceId);
  if (workspace === null) throw new LifecycleError(`workspace not found: ${input.workspaceId}`);
  const git = gitOps(input.git);
  const children = activeChildren(input.registry, workspace);
  const integrationWorkspaceIds = [workspace.id, ...children.map((child) => child.id)];
  const integrationIds = integrationWorkspaceIds.flatMap((id) =>
    input.registry.integrations
      .listForWorkspace(id)
      .filter((integration) => UNSETTLED_INTEGRATION_STATUSES.has(integration.status))
      .map((integration) => integration.id),
  );

  let state: WorkState | null = null;
  if (await pathExists(workspace.path)) {
    try {
      state = await collectWorkState(git, workspace.path, workspace.baseRevision);
    } catch {
      state = null;
    }
  }
  const untrackedFiles = state?.untracked
    ? await countRepositoryPaths(git, workspace.path, [
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
      ])
    : 0;
  const conflictedFiles = state?.conflicted
    ? await countRepositoryPaths(git, workspace.path, [
        "diff",
        "--name-only",
        "-z",
        "--diff-filter=U",
      ])
    : 0;
  const dirtyFiles = state === null ? 0 : state.paths.length;
  const modifiedFiles = Math.max(0, dirtyFiles - untrackedFiles - conflictedFiles);
  const uniqueCommits = state === null ? 0 : Math.max(state.uniqueCommits, 0);
  const notBackedUp = state === null ? [] : state.notBackedUp;
  const hasLoss =
    dirtyFiles > 0 ||
    uniqueCommits > 0 ||
    notBackedUp.length > 0 ||
    children.length > 0 ||
    integrationIds.length > 0;

  return {
    workspaceId: workspace.id,
    displayName: workspace.displayName,
    path: workspace.path,
    branch: workspace.branch,
    readable: state !== null,
    dirty: state !== null && (state.dirty || state.untracked || state.conflicted),
    untracked: state?.untracked === true,
    conflicted: state?.conflicted === true,
    dirtyFiles,
    dirtyCount: dirtyFiles,
    untrackedFiles,
    untrackedCount: untrackedFiles,
    modifiedFiles,
    conflictedFiles,
    paths: state === null ? [] : state.paths,
    notBackedUpFiles: notBackedUp.length,
    notBackedUp,
    uniqueCommits,
    isolatedChildren: children.length,
    isolatedChildIds: children.map((child) => child.id),
    pendingIntegrations: integrationIds.length,
    pendingIntegrationIds: integrationIds,
    hasLoss,
  };
}

/** Alias with the report-style name. */
export const workspaceLossReport = inspectWorkspaceLoss;

function associationsFor(env: LifecycleEnv, workspaceId: string): SessionAssociation[] {
  return env.registry.associations.listForWorkspace(workspaceId);
}

/**
 * Persist the registry tombstone (associations, base and recovery revision) before anything is
 * removed. The entry is completed immediately: it is recovery metadata, not an open operation.
 */
function recordTombstone(
  env: LifecycleEnv,
  workspace: WorkspaceRecord,
  reason: string | null,
  discarded: DiscardedState | null,
  recoveryRevision: string | null,
): number {
  const tombstone: TombstoneRecord = {
    workspaceId: workspace.id,
    repositoryId: workspace.repositoryId,
    kind: workspace.kind,
    provenance: workspace.provenance,
    lifecycle: workspace.lifecycle,
    displayName: workspace.displayName,
    namingSource: workspace.namingSource,
    path: workspace.path,
    previousPaths: workspace.previousPaths,
    branch: workspace.branch,
    baseRevision: workspace.baseRevision,
    recoveryRevision,
    primaryOdd: workspace.primaryOdd,
    associatedOdds: workspace.associatedOdds,
    activeOdd: workspace.activeOdd,
    associations: associationsFor(env, workspace.id),
    reason,
    discarded,
  };
  const journalId = env.registry.journal.start(
    workspaceScope(workspace.id),
    "workspace_tombstone",
    tombstone,
  );
  env.registry.journal.complete(journalId, tombstone);
  return journalId;
}

function existingTombstone(env: LifecycleEnv, workspaceId: string): number | null {
  const entries = env.registry.journal.list({
    scope: workspaceScope(workspaceId),
    operation: "workspace_tombstone",
  });
  return entries.at(-1)?.id ?? null;
}

/** Archive workspace metadata and history without touching the directory. */
export async function archiveWorkspace(options: ArchiveOptions): Promise<WorkspaceRecord> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  if (workspace.kind !== "root") {
    throw new LifecycleError(`child workspaces are removed, not archived: ${workspace.id}`);
  }
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    if (workspace.lifecycle === "archived") return workspace;
    const blockers = structuralBlockers(env, workspace);
    if (blockers.length > 0) throw new WorkspaceBlockedError(workspace.id, blockers);

    const revision = (await headRevision(env.git, workspace.path)) ?? workspace.recoveryRevision;
    recordTombstone(env, workspace, options.reason ?? null, null, revision);
    if (revision !== workspace.recoveryRevision) {
      env.registry.workspaces.setRecoveryRevision(workspace.id, revision);
    }
    return env.registry.workspaces.setLifecycle(workspace.id, "archived");
  } finally {
    releaseAll(locks);
  }
}

/** Options of the guarded/force close action. */
export interface RemoveWorkspaceOptions extends RemoveOptions {
  /** Force close: cascade children and discard dirty state/integrations. */
  force?: boolean;
  /** Alias of force for callers that describe cascading removal. */
  cascade?: boolean;
  reason?: string | null;
}

export interface CloseWorkspaceResult extends RemovalResult {
  loss: WorkspaceLossReport;
  removedChildren: WorkspaceId[];
  closed: boolean;
}

/**
 * Guarded removal: block while safety preconditions fail, persist the tombstone, then remove the
 * worktree without `--force`. Sessions, branches and unpublished commits are never deleted.
 * In force mode the worktree is closed anyway, cascading force-removal of isolated children and
 * discarding retained integrations, while still preserving sessions, branches and ODD metadata.
 */
export async function removeWorkspace(
  options: RemoveWorkspaceOptions,
): Promise<CloseWorkspaceResult> {
  const env = lifecycleEnv(options);
  const workspace = requireWorkspace(env, options.workspaceId);
  const repository = requireRepository(env, workspace.repositoryId);
  const locks = acquireLocks(env, workspace.id, repository.id);
  try {
    return await removeLocked(env, repository, workspace, options);
  } finally {
    releaseAll(locks);
  }
}

async function removeLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  workspace: WorkspaceRecord,
  options: RemoveWorkspaceOptions,
): Promise<CloseWorkspaceResult> {
  const primaryPath = await canonicalPath(repository.primaryPath);
  const workspacePath = await canonicalPath(workspace.path);
  const started = env.now();
  if (workspacePath === primaryPath) {
    throw new WorkspaceBlockedError(workspace.id, [
      { code: "primary-checkout", detail: "the primary checkout is protected" },
    ]);
  }

  const force =
    options.force === true ||
    options.cascade === true ||
    (options.discardDirty === true && options.acknowledgeUniqueCommits === true);
  const discardDirty = options.discardDirty === true || force;
  const acknowledgeUniqueCommits = options.acknowledgeUniqueCommits === true || force;
  const effectiveOptions: RemoveOptions = {
    ...options,
    discardDirty,
    acknowledgeUniqueCommits,
  };

  const associations = associationsFor(env, workspace.id);
  const blockers = structuralBlockers(env, workspace, {
    ignoreActiveChildren: force,
    ignorePendingIntegrations: force,
  });
  if (blockers.length > 0) throw new WorkspaceBlockedError(workspace.id, blockers);

  // Validate the root worktree and its state before any cascade: a moved/replaced root must be
  // refused without deleting its isolated children or touching the registry.
  const rootPathExists = await pathExists(workspace.path);
  let state: WorkState | null = null;
  let discarded: DiscardedState | null = null;
  if (rootPathExists) {
    const worktrees = await env.git.listWorktrees(repository.primaryPath);
    const entry = worktrees.find(
      (candidate) => candidate.path === workspacePath || candidate.path === workspace.path,
    );
    if (entry === undefined || entry.path !== workspacePath) {
      throw new WorkspaceBlockedError(workspace.id, [
        {
          code: "unknown-worktree",
          detail: `${workspace.path} is not a registered worktree of this repository`,
        },
      ]);
    }
    // A path recreated as a different linked worktree is not this workspace: refuse before
    // deleting the replacement or its children. The recorded admin dir and identity marker bind
    // the path to this workspace record.
    if (workspace.gitAdminDir !== null) {
      const marker =
        entry.adminDir === null ? null : await env.git.readIdentityMarker(entry.adminDir);
      if (
        entry.adminDir !== workspace.gitAdminDir ||
        (marker !== null && marker !== workspace.id)
      ) {
        throw new WorkspaceBlockedError(workspace.id, [
          {
            code: "unknown-worktree",
            detail: `${workspace.path} now holds a different worktree than the one recorded for this workspace`,
          },
        ]);
      }
    }
    try {
      state = await collectWorkState(env.git, workspace.path, workspace.baseRevision);
    } catch (error) {
      throw new WorkspaceBlockedError(workspace.id, [
        { code: "unknown-work-state", detail: errorMessage(error) },
      ]);
    }
    const dirty = state.dirty || state.untracked || state.conflicted;
    const stateBlockers = removalStateBlockers(state, dirty, effectiveOptions);
    if (stateBlockers.length > 0) throw new WorkspaceBlockedError(workspace.id, stateBlockers);
    discarded =
      dirty || state.uniqueCommits !== 0 || state.notBackedUp.length > 0
        ? {
            dirty: state.dirty,
            untracked: state.untracked,
            conflicted: state.conflicted,
            paths: state.paths,
            notBackedUp: state.notBackedUp,
            uniqueCommits: Math.max(state.uniqueCommits, 0),
          }
        : null;
  }

  const loss = await inspectWorkspaceLoss({
    registry: env.registry,
    workspaceId: workspace.id,
    ...(options.git === undefined ? {} : { git: options.git }),
  });
  const removedChildren: WorkspaceId[] = [];
  if (force && workspace.kind === "root") {
    for (const child of activeChildren(env.registry, workspace)) {
      await removeChildWorkspaceLocked(env, repository, child, {
        workspaceId: child.id,
        force: true,
        discardDirty: true,
        acknowledgeUniqueCommits: true,
        reason: options.reason ?? "parent workspace force-closed",
      });
      removedChildren.push(child.id);
    }
  }

  if (!rootPathExists) {
    // Nothing to remove: keep the tombstone current and retire the record as closed.
    const tombstoneJournalId =
      existingTombstone(env, workspace.id) ??
      recordTombstone(env, workspace, "directory already absent", null, workspace.recoveryRevision);
    if (force) discardOutstandingIntegrations(env.registry, workspace.id);
    env.registry.workspaces.setClosed(workspace.id, true);
    const archived = env.registry.workspaces.setLifecycle(workspace.id, "archived");
    return {
      workspace: archived,
      removedPath: null,
      discarded: null,
      tombstoneJournalId,
      associationsPreserved: associations.length,
      branch: workspace.branch,
      loss,
      removedChildren,
      closed: archived.closed === true,
    };
  }
  if (state === null) {
    throw new WorkspaceBlockedError(workspace.id, [
      { code: "unknown-worktree", detail: `${workspace.path} could not be read` },
    ]);
  }

  const journalId = env.registry.journal.start(workspaceScope(workspace.id), "workspace_remove", {
    workspaceId: workspace.id,
    path: workspace.path,
    branch: workspace.branch,
    discardDirty,
    acknowledgeUniqueCommits,
    force,
    cascadeChildren: removedChildren,
  });
  try {
    const revision = (await headRevision(env.git, workspace.path)) ?? workspace.recoveryRevision;
    // The tombstone is durable before the directory is touched.
    const tombstoneJournalId = recordTombstone(
      env,
      workspace,
      options.reason ?? (force ? "force-closed" : "removed"),
      discarded,
      revision,
    );
    if (revision !== workspace.recoveryRevision) {
      env.registry.workspaces.setRecoveryRevision(workspace.id, revision);
    }
    if (discarded !== null && (state.dirty || state.untracked || state.conflicted)) {
      await discardWorktreeState(env.git, workspace.path, state);
    }
    await env.git.removeWorktree(
      repository.primaryPath,
      workspace.path,
      force ? { force: true } : undefined,
    );
    if (force) discardOutstandingIntegrations(env.registry, workspace.id);
    env.registry.workspaces.setClosed(workspace.id, true);
    const archived = env.registry.workspaces.setLifecycle(workspace.id, "archived");
    env.registry.journal.complete(journalId, { path: workspace.path, discarded, removedChildren });
    env.debug.log("remove", {
      workspace: workspace.id,
      repository: repository.id,
      kind: workspace.kind,
      path: workspace.path,
      branch: workspace.branch,
      outcome: "removed",
      durationMs: env.now() - started,
    });
    return {
      workspace: archived,
      removedPath: workspace.path,
      discarded,
      tombstoneJournalId,
      associationsPreserved: associations.length,
      branch: workspace.branch,
      loss,
      removedChildren,
      closed: archived.closed === true,
    };
  } catch (error) {
    env.registry.journal.fail(journalId, { path: workspace.path, error: errorMessage(error) });
    env.debug.log("remove", {
      workspace: workspace.id,
      repository: repository.id,
      kind: workspace.kind,
      path: workspace.path,
      outcome: "failed",
      durationMs: env.now() - started,
      reason: errorMessage(error),
    });
    throw error;
  }
}

/** Close a workspace: force-closes it (cascading children) when `force` is set. */
export async function closeWorkspace(
  options: WorkspaceOptions & { force?: boolean; reason?: string | null },
): Promise<CloseWorkspaceResult> {
  return await removeWorkspace({
    ...options,
    ...(options.force === true
      ? { force: true, discardDirty: true, acknowledgeUniqueCommits: true }
      : {}),
  });
}

/** Force close: remove the worktree even with losses, cascading isolated children. */
export async function forceCloseWorkspace(
  options: WorkspaceOptions & { reason?: string | null },
): Promise<CloseWorkspaceResult> {
  return await closeWorkspace({ ...options, force: true });
}

function removalStateBlockers(
  state: WorkState,
  dirty: boolean,
  options: RemoveOptions,
): WorkspaceBlocker[] {
  const blockers: WorkspaceBlocker[] = [];
  if (dirty && options.discardDirty !== true) {
    blockers.push({
      code: "uncommitted-work",
      detail: `${state.paths.length} path(s) hold uncommitted state; discardDirty is required`,
    });
  }
  if (state.uniqueCommits !== 0 && options.acknowledgeUniqueCommits !== true) {
    blockers.push({
      code: "unique-commits",
      detail:
        state.uniqueCommits < 0
          ? "the unique commit state is unknown"
          : `${state.uniqueCommits} commit(s) are not integrated`,
    });
  }
  const artifacts = state.notBackedUp;
  if (artifacts.length > 0 && options.discardDirty !== true) {
    // Ignored local files are not backed up; removal never deletes them silently.
    blockers.push({
      code: "local-artifacts",
      detail: `${artifacts.length} ignored local file(s) are not backed up`,
    });
  }
  return blockers;
}
