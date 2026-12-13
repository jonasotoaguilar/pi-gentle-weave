import type { Registry } from "../registry/index.ts";
import type { RepositoryRecord, WorkspaceId, WorkspaceRecord } from "../types.ts";
import { structuralBlockers } from "./blockers.ts";
import { canonicalPath, lifecycleEnv, pathExists } from "./env.ts";
import type {
  CleanupCandidate,
  CleanupCandidatesContext,
  CleanupEligibility,
  EligibilityContext,
} from "./types.ts";
import { isRegenerableArtifact, listIgnoredPaths } from "./workstate.ts";

/**
 * Whether a legacy provisional root workspace may be cleaned up (PRD 4.5.1). Only rows
 * recorded provisionally by older builds qualify; nothing creates them any more.
 *
 * Physical location, legacy branch naming, session count and a clean tree never establish
 * eligibility on their own. Every unknown condition fails closed and is reported as a reason.
 */
export async function eligibilityForProvisionalCleanup(
  record: WorkspaceRecord,
  context: EligibilityContext,
): Promise<CleanupEligibility> {
  const env = lifecycleEnv(context);
  // The registry is the source of truth; a caller's snapshot may predate the latest transition.
  const workspace = env.registry.workspaces.get(record.id) ?? record;
  const reasons: string[] = [];
  const add = (code: string): void => {
    if (!reasons.includes(code)) reasons.push(code);
  };
  const verdict = (): CleanupEligibility => ({ eligible: reasons.length === 0, reasons });

  if (workspace.kind !== "root") add("kind:worker-verify");
  if (workspace.provenance === "manual") add("provenance:manual");
  if (workspace.provenance === "external") add("provenance:external");
  if (workspace.lifecycle === "archived") add("lifecycle:archived");
  if (workspace.lifecycle === "missing") add("lifecycle:missing");
  if (
    workspace.namingSource !== "provisional" ||
    workspace.primaryOdd !== null ||
    workspace.activeOdd !== null ||
    workspace.associatedOdds.length > 0
  ) {
    add("identity:identified");
  }
  if (workspace.parentWorkspaceId !== null) add("child-workspace");
  if (context.currentWorkspaceId != null && context.currentWorkspaceId === workspace.id) {
    add("current-workspace");
  }

  const repository = env.registry.repositories.get(workspace.repositoryId);
  if (repository === null) {
    add("unknown-repository");
    return verdict();
  }

  if ((await canonicalPath(repository.primaryPath)) === (await canonicalPath(workspace.path))) {
    add("primary-checkout");
  }

  for (const blocker of structuralBlockers(env, workspace)) add(blocker.code);

  const exists = await pathExists(workspace.path);
  if (!exists) {
    // An interrupted creation left nothing behind; a lost created workspace keeps its identity
    // unknown and stays retained.
    if (workspace.creationState === "created") add("lifecycle:missing");
    return verdict();
  }

  await inspectWorktree(env, workspace, repository, add);
  return verdict();
}

async function inspectWorktree(
  env: ReturnType<typeof lifecycleEnv>,
  workspace: WorkspaceRecord,
  repository: RepositoryRecord,
  add: (code: string) => void,
): Promise<void> {
  try {
    const worktrees = await env.git.listWorktrees(repository.primaryPath);
    const entry = worktrees.find((candidate) => candidate.path === workspace.path);
    if (entry === undefined) {
      add("unknown-worktree");
    } else {
      if (
        workspace.gitAdminDir !== null &&
        entry.adminDir !== null &&
        workspace.gitAdminDir !== entry.adminDir
      ) {
        add("unknown-worktree");
      }
      if (entry.adminDir !== null) {
        const marker = await env.git.readIdentityMarker(entry.adminDir);
        if (marker !== null && marker !== workspace.id) add("unknown-worktree");
      }
    }
  } catch {
    add("unknown-work-state");
  }

  try {
    const facts = await env.git.statusFacts(workspace.path);
    if (facts.dirty || facts.untracked || facts.conflicted) add("uncommitted-work");
  } catch {
    add("unknown-work-state");
  }

  if (workspace.baseRevision === null) {
    add("unique-commits");
  } else {
    try {
      if (await env.git.hasUniqueCommits(workspace.path, workspace.baseRevision)) {
        add("unique-commits");
      }
    } catch {
      add("unknown-work-state");
    }
  }

  try {
    const artifacts = (await listIgnoredPaths(env.git, workspace.path)).filter(
      (path) => !isRegenerableArtifact(path, env.config),
    );
    if (artifacts.length > 0) add("local-artifacts");
  } catch {
    add("unknown-work-state");
  }
}

/** Whether any conversation bound to the workspace carries meaning worth archiving instead. */
function hasMeaningfulConversation(registry: Registry, workspaceId: WorkspaceId): boolean {
  const sessionIds = new Set(
    registry.associations.listForWorkspace(workspaceId).map((association) => association.sessionId),
  );
  for (const sessionId of sessionIds) {
    if (registry.sessions.get(sessionId)?.meaningful === true) return true;
  }
  return false;
}

/**
 * Candidates for the automatic cleanup of unused legacy provisional workspaces: eligible
 * automatic rows recorded provisionally by older builds, with no meaningful conversation.
 * Manual and external workspaces are never
 * candidates, whatever their state.
 */
export async function emptyWorkspaceCleanupCandidates(
  context: CleanupCandidatesContext,
): Promise<CleanupCandidate[]> {
  const env = lifecycleEnv(context);
  const repositories: RepositoryRecord[] =
    context.repositoryId !== undefined
      ? [env.registry.repositories.get(context.repositoryId)].filter(
          (repository): repository is RepositoryRecord => repository !== null,
        )
      : env.registry.repositories.list();

  const candidates: CleanupCandidate[] = [];
  for (const repository of repositories) {
    // Resolve each registered repository against Git and validate its canonical identity.
    try {
      const identity = await env.git.resolveRepository(repository.primaryPath);
      if (identity.commonDir !== repository.commonDir) continue;
    } catch {
      continue;
    }

    const workspaces = env.registry.workspaces.list({
      repositoryId: repository.id,
      kind: "root",
      provenance: "automatic",
    });
    for (const workspace of workspaces) {
      if (workspace.namingSource !== "provisional") continue;
      if (hasMeaningfulConversation(env.registry, workspace.id)) continue;
      const eligibility = await eligibilityForProvisionalCleanup(workspace, context);
      if (!eligibility.eligible) continue;
      candidates.push({ workspace, ...eligibility });
    }
  }
  return candidates;
}
