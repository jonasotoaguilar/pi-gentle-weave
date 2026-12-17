/**
 * Non-destructive cleanup preview (PRD 4.5.1).
 *
 * The preview shows the scope, the repository grouping, every delegated worktree with its reasons
 * and an estimate of the reclaimable space. It mutates nothing, takes no lock and never infers
 * ownership from a name, a prefix or a location: the durable repository registry is the
 * enumeration source and each worktree's own settled state is the only verdict. Workspaces a
 * person created are never candidates.
 */

import type { RepositoryId, RepositoryRecord, WorkspaceId } from "../types.ts";
import { type ChildPlan, type ChildTotals, childPlans, childTotals } from "./children.ts";
import { type CleanupContext, type CleanupEnv, cleanupEnv, errorMessage } from "./env.ts";
import {
  type CleanupMode,
  type WorkspacePlan,
  type WorkspaceTotals,
  workspacePlans,
  workspaceTotals,
} from "./workspaces.ts";

export type CleanupScope = "project" | "global";

export interface SkippedRepository {
  /** Durable repository id; the canonical common directory when it is not registered. */
  repositoryId: RepositoryId;
  reason: string;
}

export interface CleanupRepositoryGroup {
  repositoryId: RepositoryId;
  repoPath?: string;
  /** Worker and verify worktrees of the repository, with their own removal verdict. */
  children: ChildPlan[];
  /** Managed root worktrees of the repository, with their removal verdict for the mode. */
  workspaces: WorkspacePlan[];
  skippedRepos: SkippedRepository[];
}

export interface CleanupTotals {
  repositories: number;
  /** Subagent worktrees: how many may go, how many are protected and how many are orphans. */
  subagents: ChildTotals;
  /** Managed root worktrees of the scope, and what a removal would discard. */
  workspaces: WorkspaceTotals;
}

export interface CleanupPreview {
  scope: CleanupScope;
  /** Mode the preview was computed for; force confirms discarding losses and cascades. */
  mode: CleanupMode;
  groups: CleanupRepositoryGroup[];
  totals: CleanupTotals;
}

export interface CleanupPreviewInput extends CleanupContext {
  scope: CleanupScope;
  /** `clean` removes only worktrees with nothing uncommitted; `force` also removes dirty ones. */
  mode?: CleanupMode | undefined;
  /** Restrict the plan to one workspace (managed id or `unmanaged:<path>`). */
  only?: readonly string[] | undefined;
  /** Repository to clean when the scope is `project`. */
  repoPath?: string;
  /** Workspace bound to the current session; never a candidate. */
  currentWorkspaceId?: WorkspaceId | null;
}

export async function previewCleanup(input: CleanupPreviewInput): Promise<CleanupPreview> {
  const env = cleanupEnv(input);
  const groups = await scopeGroups(env, input);
  return {
    scope: input.scope,
    mode: input.mode ?? "clean",
    groups,
    totals: totalsOf(groups),
  };
}

/** Repository group of one validated repository, or a skipped group with its explanation. */
export async function repositoryGroup(
  env: CleanupEnv,
  repository: RepositoryRecord,
  currentWorkspaceId: WorkspaceId | null,
  mode: CleanupMode = "clean",
  only?: readonly string[],
): Promise<CleanupRepositoryGroup> {
  const invalid = await invalidIdentity(env, repository);
  if (invalid !== null) return skippedGroup(repository, invalid);

  // One shared inode set per repository, so a shared resource is never double-counted.
  const allChildren = await childPlans({
    registry: env.registry,
    repositoryId: repository.id,
    currentWorkspaceId,
    mode,
    counted: new Set<string>(),
    liveSessionPaths: env.liveSessionPaths,
  });
  const onlySet = only === undefined ? null : new Set(only);
  const children =
    onlySet === null
      ? allChildren
      : allChildren.filter(
          (child) =>
            onlySet.has(child.workspaceId) ||
            (child.parentWorkspaceId !== null && onlySet.has(child.parentWorkspaceId)),
        );
  const workspaces = await workspacePlans({
    registry: env.registry,
    git: env.git,
    repositoryId: repository.id,
    primaryPath: repository.primaryPath,
    currentWorkspaceId,
    mode,
    only,
    liveSessionPaths: env.liveSessionPaths,
  });
  return {
    repositoryId: repository.id,
    repoPath: repository.primaryPath,
    children,
    workspaces,
    skippedRepos: [],
  };
}

async function scopeGroups(
  env: CleanupEnv,
  input: CleanupPreviewInput,
): Promise<CleanupRepositoryGroup[]> {
  if (input.scope === "project") return projectGroups(env, input);
  return globalGroups(env, input);
}

async function projectGroups(
  env: CleanupEnv,
  input: CleanupPreviewInput,
): Promise<CleanupRepositoryGroup[]> {
  const repoPath = input.repoPath;
  if (repoPath === undefined) return [];
  let commonDir: string;
  try {
    commonDir = (await env.git.resolveRepository(repoPath)).commonDir;
  } catch (error) {
    return [
      {
        repositoryId: repoPath,
        repoPath,
        children: [],
        workspaces: [],
        skippedRepos: [
          {
            repositoryId: repoPath,
            reason: `the repository is missing or inaccessible: ${errorMessage(error)}`,
          },
        ],
      },
    ];
  }
  const repository = env.registry.repositories.getByCommonDir(commonDir);
  if (repository === null) {
    return [
      {
        repositoryId: commonDir,
        repoPath,
        children: [],
        workspaces: [],
        skippedRepos: [
          {
            repositoryId: commonDir,
            reason: `the repository at ${repoPath} is not registered, so it owns no workspaces to clean`,
          },
        ],
      },
    ];
  }
  return [
    await repositoryGroup(
      env,
      repository,
      input.currentWorkspaceId ?? null,
      input.mode,
      input.only,
    ),
  ];
}

async function globalGroups(
  env: CleanupEnv,
  input: CleanupPreviewInput,
): Promise<CleanupRepositoryGroup[]> {
  const records = env.registry.repositories.list();
  const failures = new Map<RepositoryId, string>();
  const validated: RepositoryRecord[] = [];
  for (const record of records) {
    const invalid = await invalidIdentity(env, record);
    if (invalid === null) validated.push(record);
    else failures.set(record.id, invalid);
  }
  for (const [id, reason] of ambiguousIdentities(validated)) failures.set(id, reason);

  const groups: CleanupRepositoryGroup[] = [];
  for (const record of records) {
    const failure = failures.get(record.id);
    if (failure !== undefined) {
      groups.push(skippedGroup(record, failure));
      continue;
    }
    groups.push(
      await repositoryGroup(env, record, input.currentWorkspaceId ?? null, input.mode, input.only),
    );
  }
  return groups;
}

/** Validate one registered repository against Git and its recorded canonical identity. */
async function invalidIdentity(
  env: CleanupEnv,
  repository: RepositoryRecord,
): Promise<string | null> {
  try {
    const info = await env.git.resolveRepository(repository.primaryPath);
    if (info.commonDir !== repository.commonDir) {
      return (
        `the repository at ${repository.primaryPath} now resolves to ${info.commonDir}, ` +
        `not its recorded identity ${repository.commonDir}`
      );
    }
    return null;
  } catch (error) {
    return `the repository is missing or inaccessible: ${errorMessage(error)}`;
  }
}

/** Registered repositories that resolve to the same canonical identity are never acted on. */
function ambiguousIdentities(validated: readonly RepositoryRecord[]): Map<RepositoryId, string> {
  const byCommonDir = new Map<string, RepositoryRecord[]>();
  for (const record of validated) {
    const group = byCommonDir.get(record.commonDir) ?? [];
    group.push(record);
    byCommonDir.set(record.commonDir, group);
  }
  const ambiguous = new Map<RepositoryId, string>();
  for (const [commonDir, group] of byCommonDir) {
    if (group.length < 2) continue;
    const ids = group.map((record) => record.id).join(", ");
    for (const record of group) {
      ambiguous.set(
        record.id,
        `the repository identity ${commonDir} is ambiguous: it is registered as ${ids}`,
      );
    }
  }
  return ambiguous;
}

function skippedGroup(repository: RepositoryRecord, reason: string): CleanupRepositoryGroup {
  return {
    repositoryId: repository.id,
    repoPath: repository.primaryPath,
    children: [],
    workspaces: [],
    skippedRepos: [{ repositoryId: repository.id, reason }],
  };
}

function totalsOf(groups: readonly CleanupRepositoryGroup[]): CleanupTotals {
  return {
    repositories: groups.length,
    subagents: childTotals(groups.flatMap((group) => group.children)),
    workspaces: workspaceTotals(groups.flatMap((group) => group.workspaces)),
  };
}
