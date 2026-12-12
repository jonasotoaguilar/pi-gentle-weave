/**
 * Non-destructive cleanup preview (PRD 4.5.1).
 *
 * The preview shows the scope, the repository grouping, every candidate with its reasons, the
 * conversation counts and an estimate of the reclaimable space. It mutates nothing, takes no lock
 * and never infers ownership from a name, a prefix or a location: the durable repository registry
 * is the enumeration source and the lifecycle eligibility check is the only verdict.
 */

import { eligibilityForProvisionalCleanup } from "../lifecycle/index.ts";
import type {
  Lifecycle,
  RepositoryId,
  RepositoryRecord,
  SessionRecord,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import { type ChildPlan, type ChildTotals, childPlans, childTotals } from "./children.ts";
import { type CleanupContext, type CleanupEnv, cleanupEnv, errorMessage } from "./env.ts";
import { measureWorkspaceBytes } from "./measure.ts";

export type CleanupScope = "project" | "global";

/** What execute does with a candidate: `retire` removes the directory, `archive` keeps it. */
export type CleanupAction = "retire" | "archive" | "none";

export interface CleanupWorkspacePlan {
  id: WorkspaceId;
  displayName: string;
  path: string;
  lifecycle: Lifecycle;
  sessions: number;
  meaningfulSessions: number;
  eligible: boolean;
  action: CleanupAction;
  /** Machine-readable protection reasons; empty when eligible. */
  reasons: string[];
  /** Bytes the candidate would release, null when archive-only or not reliably measurable. */
  reclaimableBytes: number | null;
}

export interface SkippedRepository {
  /** Durable repository id; the canonical common directory when it is not registered. */
  repositoryId: RepositoryId;
  reason: string;
}

export interface CleanupRepositoryGroup {
  repositoryId: RepositoryId;
  repoPath?: string;
  workspaces: CleanupWorkspacePlan[];
  /** Worker and verify worktrees of the repository, with their own removal verdict. */
  children: ChildPlan[];
  skippedRepos: SkippedRepository[];
}

export interface CleanupTotals {
  repositories: number;
  workspaces: number;
  eligible: number;
  protected: number;
  sessions: number;
  retirable: number;
  archivable: number;
  /** Subagent worktrees: how many may go, how many are protected and how many are orphans. */
  subagents: ChildTotals;
  reclaimableBytes: number | null;
}

export interface CleanupPreview {
  scope: CleanupScope;
  groups: CleanupRepositoryGroup[];
  totals: CleanupTotals;
}

export interface CleanupPreviewInput extends CleanupContext {
  scope: CleanupScope;
  /** Repository to clean when the scope is `project`. */
  repoPath?: string;
  /** Workspace bound to the current session; never a candidate. */
  currentWorkspaceId?: WorkspaceId | null;
}

export async function previewCleanup(input: CleanupPreviewInput): Promise<CleanupPreview> {
  const env = cleanupEnv(input);
  const groups = await scopeGroups(env, input);
  return { scope: input.scope, groups, totals: totalsOf(groups) };
}

/** Repository group of one validated repository, or a skipped group with its explanation. */
export async function repositoryGroup(
  env: CleanupEnv,
  repository: RepositoryRecord,
  currentWorkspaceId: WorkspaceId | null,
): Promise<CleanupRepositoryGroup> {
  const invalid = await invalidIdentity(env, repository);
  if (invalid !== null) return skippedGroup(repository, invalid);

  // One shared inode set per repository, so a shared resource is never double-counted.
  const counted = new Set<string>();
  const children = await childPlans({
    registry: env.registry,
    repositoryId: repository.id,
    currentWorkspaceId,
    counted,
  });
  // A parent never leaves while a child it owns still holds unresolved work (the cascade fails
  // closed): the protection is a reason on the parent, not a silent skip.
  const blocking = new Map<WorkspaceId, number>();
  for (const child of children) {
    if (child.removable || child.parentWorkspaceId === null) continue;
    blocking.set(child.parentWorkspaceId, (blocking.get(child.parentWorkspaceId) ?? 0) + 1);
  }
  const workspaces: CleanupWorkspacePlan[] = [];
  for (const workspace of env.registry.workspaces.list({
    repositoryId: repository.id,
    kind: "root",
  })) {
    workspaces.push(
      await workspacePlan(
        env,
        workspace,
        currentWorkspaceId,
        counted,
        blocking.get(workspace.id) ?? 0,
      ),
    );
  }
  return {
    repositoryId: repository.id,
    repoPath: repository.primaryPath,
    workspaces,
    children,
    skippedRepos: [],
  };
}

/**
 * Plan one workspace: eligibility comes from the lifecycle engine, never from this module.
 * `counted` is the shared inode set of the repository, or null when no size estimate is needed.
 */
export async function workspacePlan(
  env: CleanupEnv,
  workspace: WorkspaceRecord,
  currentWorkspaceId: WorkspaceId | null,
  counted: Set<string> | null,
  blockingChildren = 0,
): Promise<CleanupWorkspacePlan> {
  const associations = env.registry.associations.listForWorkspace(workspace.id);
  const sessionIds = [...new Set(associations.map((association) => association.sessionId))];
  const sessions = sessionIds
    .map((id) => env.registry.sessions.get(id))
    .filter((session): session is SessionRecord => session !== null);
  const meaningfulSessions = sessions.filter((session) => session.meaningful).length;

  const eligibility = await eligibilityForProvisionalCleanup(
    workspace,
    env.eligibilityContext(currentWorkspaceId),
  );
  const reasons = [...eligibility.reasons];
  if (blockingChildren > 0) {
    reasons.push(
      `${blockingChildren} subagent worktree${blockingChildren === 1 ? "" : "s"} born from it still hold unresolved work`,
    );
  }
  const eligible = eligibility.eligible && blockingChildren === 0;
  const action: CleanupAction = !eligible ? "none" : meaningfulSessions > 0 ? "archive" : "retire";

  return {
    id: workspace.id,
    displayName: workspace.displayName,
    path: workspace.path,
    lifecycle: workspace.lifecycle,
    sessions: sessionIds.length,
    meaningfulSessions,
    eligible,
    action,
    reasons,
    reclaimableBytes:
      action === "retire" && counted !== null
        ? await measureWorkspaceBytes(workspace.path, counted)
        : null,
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
        workspaces: [],
        children: [],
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
        workspaces: [],
        children: [],
        skippedRepos: [
          {
            repositoryId: commonDir,
            reason: `the repository at ${repoPath} is not registered, so it owns no workspaces to clean`,
          },
        ],
      },
    ];
  }
  return [await repositoryGroup(env, repository, input.currentWorkspaceId ?? null)];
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
    groups.push(await repositoryGroup(env, record, input.currentWorkspaceId ?? null));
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
    workspaces: [],
    children: [],
    skippedRepos: [{ repositoryId: repository.id, reason }],
  };
}

function totalsOf(groups: readonly CleanupRepositoryGroup[]): CleanupTotals {
  let workspaces = 0;
  let eligible = 0;
  let protectedCount = 0;
  let sessions = 0;
  let retirable = 0;
  let archivable = 0;
  let reclaimableBytes: number | null = 0;
  const allChildren: ChildPlan[] = [];

  for (const group of groups) {
    allChildren.push(...group.children);
    for (const plan of group.workspaces) {
      workspaces += 1;
      sessions += plan.sessions;
      if (!plan.eligible) {
        protectedCount += 1;
        continue;
      }
      eligible += 1;
      if (plan.action === "archive") {
        archivable += 1;
        continue;
      }
      retirable += 1;
      reclaimableBytes =
        reclaimableBytes === null || plan.reclaimableBytes === null
          ? null
          : reclaimableBytes + plan.reclaimableBytes;
    }
  }

  return {
    repositories: groups.length,
    workspaces,
    eligible,
    protected: protectedCount,
    sessions,
    retirable,
    archivable,
    subagents: childTotals(allChildren),
    reclaimableBytes,
  };
}
