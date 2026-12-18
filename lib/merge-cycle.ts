/**
 * Merge cycle: keep the base current and retire the worktrees whose work already landed.
 *
 * One check per project, shared by every session on it: the first session that asks after the TTL
 * runs it, the rest reuse the window. It does, in order:
 *
 * 1. `git fetch --prune` on the primary checkout, best effort.
 * 2. Fast-forward only: if the primary checkout is on its principal branch and clean, it is
 *    fast-forwarded to the fetched ref. A diverged or dirty checkout is left exactly as it is.
 * 3. Every active root workspace of the project is considered for auto-close only when all hold:
 *    its associated ODD exists and every task is done by commit-SHA evidence (`lib/odd/parse.ts`),
 *    its work already landed in LOCAL `main` (every commit of the odd branch is reachable from
 *    local main, or the ODD-listed commit SHAs are ancestors of local main, or the actual worktree
 *    HEAD is equivalent by ancestry or merge-tree tree equality for squash/rebase merges), and
 *    every safety guard passes (not bound/current, no live lease or agent-status, clean tree and no
 *    unbacked ignored artifacts, no active children, no pending/integrating/conflict/failed
 *    integrations, no pending move or reconciliation, provenance not external/unmanaged/primary).
 *
 * Nothing here guesses: elapsed time is never evidence, and a close keeps the branch, the ODD
 * record and all session associations.
 */

import { type AgentStatusEntry, listAgentStatusEntries } from "./agent-status.ts";
import { defaultBranchRef, localPrincipalBranch } from "./git/default-branch.ts";
import { runGit } from "./git/runner.ts";
import { isActiveChild, UNSETTLED_INTEGRATION_STATUSES } from "./lifecycle/blockers.ts";
import { canonicalPath } from "./lifecycle/env.ts";
import { defaultGitOps } from "./lifecycle/gitops.ts";
import { removeWorkspace } from "./lifecycle/removal.ts";
import { collectWorkState } from "./lifecycle/workstate.ts";
import {
  oddCommitShas,
  type ParsedOddTaskFile,
  progressAllTasksDone,
  readWorkspaceOdd,
} from "./odd/index.ts";
import { getLease, isOwnerAlive, isProcessAlive } from "./registry/index.ts";
import type { RuntimeState } from "./runtime.ts";

/**
 * How long one project's non-forced check is reused: five minutes, matching common editor
 * auto-fetch cadence (VS Code defaults to 3 minutes, IntelliJ to 20, auto-fetch plugins to 5).
 * Session start and a bash merge result force the cycle and ignore this window.
 */
const TTL_MS = 5 * 60_000;

/** How many read-only git probes may run at once against one project. */
const PROBE_CONCURRENCY = 4;

interface ProjectWindow {
  lastCheck: number;
  sessions: Set<string>;
  inflight: Promise<MergeCycleOutcome> | null;
}

const windows = new Map<string, ProjectWindow>();

export interface MergeCycleOutcome {
  fetched: boolean;
  fastForwarded: boolean;
  removed: string[];
}

export interface RunMergeCycleInput {
  state: RuntimeState;
  /** Skip the per-project TTL window. */
  force?: boolean;
  /** Contact the remote (fetch) before comparing; session start and bash merge checks force it. */
  fetch?: boolean;
  now?: () => number;
  /** Injected agent-status entries; production reads the config home. */
  agentStatus?: ReadonlyMap<string, AgentStatusEntry> | readonly AgentStatusEntry[];
  /** Config home used when reading agent-status from disk. */
  configHome?: string;
}

/** Run the cycle for this session's project, at most once per TTL across every session on it. */
export async function maybeRunMergeCycle(
  input: RunMergeCycleInput,
): Promise<MergeCycleOutcome | null> {
  const { state } = input;
  const repository = state.repository;
  if (repository === null || state.registry === null) return null;
  const now = input.now ?? (() => Date.now());
  const window = windows.get(repository.primaryPath) ?? {
    lastCheck: 0,
    sessions: new Set<string>(),
    inflight: null,
  };
  window.sessions.add(state.sessionId);
  windows.set(repository.primaryPath, window);
  // One run per project at a time: a second caller waits on the same promise instead of racing
  // the lifecycle locks of the worktree the first one is removing.
  if (window.inflight !== null) return await window.inflight;
  if (input.force !== true && now() - window.lastCheck < TTL_MS) return null;
  window.lastCheck = now();
  const run = runMergeCycle(
    state,
    input.fetch !== false,
    now(),
    input.agentStatus,
    input.configHome,
  ).finally(() => {
    window.inflight = null;
  });
  window.inflight = run;
  return await run;
}

/** A closing session leaves its project's window; the window dies with its last session. */
export function releaseMergeCycle(repositoryPath: string, sessionId: string): void {
  const window = windows.get(repositoryPath);
  if (window === undefined) return;
  window.sessions.delete(sessionId);
  if (window.sessions.size === 0) windows.delete(repositoryPath);
}

async function runMergeCycle(
  state: RuntimeState,
  fetch: boolean,
  at: number,
  injectedStatus: RunMergeCycleInput["agentStatus"],
  configHome: string | undefined,
): Promise<MergeCycleOutcome> {
  const repository = state.repository;
  const registry = state.registry;
  const outcome: MergeCycleOutcome = { fetched: false, fastForwarded: false, removed: [] };
  if (repository === null || registry === null) return outcome;
  const primary = repository.primaryPath;

  if (fetch) {
    const fetched = await runGit(primary, ["fetch", "--prune"], { allowFailure: true });
    outcome.fetched = fetched.code === 0;
  }

  const localMain = await localPrincipalBranch(primary, state.config).catch(() => null);
  if (localMain === null) return outcome;
  const baseRef = await defaultBranchRef(primary, state.config).catch(() => localMain);
  outcome.fastForwarded = await fastForwardPrimary(primary, localMain, baseRef);
  const localMainRef = `refs/heads/${localMain}`;

  const currentId = state.binding.kind === "managed" ? state.binding.workspace.id : null;
  const associatedId = registry.associations.currentWorkspaceForSession(state.sessionId);
  const statusEntries =
    injectedStatus === undefined
      ? listAgentStatusEntries({
          ...(configHome === undefined ? {} : { configHome }),
          now: at,
        })
      : Array.isArray(injectedStatus)
        ? injectedStatus
        : [...injectedStatus.values()];
  const roots = registry.workspaces
    .list({ repositoryId: repository.id, kind: "root" })
    .filter(
      (workspace) => workspace.creationState === "created" && workspace.lifecycle === "active",
    );

  // The read-only probes run a few at a time: one git process after another added up to a
  // visible pause on a project with many worktrees. Removals stay serial, because each takes the
  // repository's lifecycle lock.
  const retired = await mapLimit(roots, PROBE_CONCURRENCY, async (workspace) => {
    if (workspace.id === currentId || workspace.id === associatedId) return null;
    if (workspace.provenance === "external") return null;
    if ((await canonicalPath(workspace.path)) === (await canonicalPath(primary))) return null;
    if (workspace.pendingMove !== null) return null;
    if (leaseIsAlive(workspace.id, registry.dbPath)) return null;
    if (await agentStatusIsLive(workspace.path, statusEntries)) return null;
    if (registry.workspaces.list({ parentWorkspaceId: workspace.id }).some(isActiveChild)) {
      return null;
    }
    if (hasOutstandingIntegrations(registry, workspace)) return null;
    // A worktree born from the base and never worked in has its tip at the base commit: it is
    // trivially an ancestor of main and has no work to retire. Skip it.
    const head = await runGit(workspace.path, ["rev-parse", "HEAD"], { allowFailure: true });
    if (head.code !== 0) return null;
    if (workspace.baseRevision !== null && head.stdout.trim() === workspace.baseRevision)
      return null;
    try {
      const facts = await collectWorkState(defaultGitOps, workspace.path, workspace.baseRevision);
      if (facts.dirty || facts.untracked || facts.conflicted || facts.notBackedUp.length > 0) {
        return null;
      }
    } catch {
      return null;
    }
    const parsed = await readWorkspaceOdd(workspace, { repositoryPath: primary });
    if (parsed === null || !progressAllTasksDone(parsed.progress)) return null;
    const merged =
      (await branchCommitsInLocalMain(workspace.branch, localMainRef, primary)) ||
      (await listedCommitsInLocalMain(parsed, localMainRef, primary)) ||
      (await worktreeInLocalMain(workspace.path, localMainRef, primary));
    if (!merged) return null;
    return workspace;
  });

  for (const workspace of retired) {
    if (workspace === null) continue;
    try {
      await removeWorkspace({
        registry,
        config: state.config,
        lockDir: state.stateDir,
        workspaceId: workspace.id,
        acknowledgeUniqueCommits: true,
      });
      outcome.removed.push(workspace.displayName);
    } catch {
      // A worktree the removal guards refuse stays where it is; the next cycle may retire it.
    }
  }
  return outcome;
}

/** Whether the workspace or any child still has a retained integration undecided. */
function hasOutstandingIntegrations(
  registry: NonNullable<RuntimeState["registry"]>,
  workspace: { id: string; repositoryId: string },
): boolean {
  const ids = [
    workspace.id,
    ...registry.workspaces
      .list({ repositoryId: workspace.repositoryId, parentWorkspaceId: workspace.id })
      .map((child) => child.id),
  ];
  if (
    registry.delegations
      .list({ parentWorkspaceId: workspace.id })
      .some((delegation) => UNSETTLED_INTEGRATION_STATUSES.has(delegation.integrationStatus))
  ) {
    return true;
  }
  return ids.some((id) =>
    registry.integrations
      .listForWorkspace(id)
      .some((integration) => UNSETTLED_INTEGRATION_STATUSES.has(integration.status)),
  );
}

/** Whether a live session's agent-status entry names this workspace directory. */
async function agentStatusIsLive(
  workspacePath: string,
  entries: readonly AgentStatusEntry[],
): Promise<boolean> {
  const canonical = await canonicalPath(workspacePath);
  for (const entry of entries) {
    let entryPath = entry.cwd;
    try {
      entryPath = await canonicalPath(entry.cwd);
    } catch {
      entryPath = entry.cwd;
    }
    if (entryPath !== canonical) continue;
    if (entry.pid === null || isProcessAlive(entry.pid)) return true;
  }
  return false;
}

/**
 * Whether every commit of the workspace's branch is already reachable from local main. This is
 * the branch-commit comparison the auto-close uses when the branch still exists.
 */
async function branchCommitsInLocalMain(
  branch: string | null,
  localMainRef: string,
  primaryPath: string,
): Promise<boolean> {
  if (branch === null || branch.trim() === "") return false;
  const result = await runGit(primaryPath, ["rev-list", branch, "--not", localMainRef], {
    allowFailure: true,
  });
  return result.code === 0 && result.stdout.trim() === "";
}

/**
 * Whether every commit SHA recorded in the ODD task rows is an ancestor of local main. Foreign or
 * unresolvable hashes simply fail this proof; the branch/HEAD checks still decide.
 */
async function listedCommitsInLocalMain(
  parsed: ParsedOddTaskFile,
  localMainRef: string,
  primaryPath: string,
): Promise<boolean> {
  const shas = oddCommitShas(parsed.tasks);
  if (shas.length === 0) return false;
  for (const sha of shas) {
    const ancestor = await runGit(primaryPath, ["merge-base", "--is-ancestor", sha, localMainRef], {
      allowFailure: true,
    });
    if (ancestor.code !== 0) return false;
  }
  return true;
}

/**
 * Whether the actual worktree HEAD is already contained in local main, either by ancestry or by
 * squash/rebase equivalence: merging main with HEAD is a tree no-op equal to main's tree.
 */
export async function worktreeInLocalMain(
  workspacePath: string,
  localMainRef: string,
  primaryPath: string,
): Promise<boolean> {
  const main = await runGit(primaryPath, ["rev-parse", "--verify", "--quiet", localMainRef], {
    allowFailure: true,
  });
  if (main.code !== 0) return false;
  const head = await runGit(workspacePath, ["rev-parse", "--verify", "HEAD"], {
    allowFailure: true,
  });
  if (head.code !== 0) return false;
  const headRevision = head.stdout.trim();
  const mainRevision = main.stdout.trim();
  if (headRevision === "" || mainRevision === "") return false;
  if (headRevision === mainRevision) return true;
  const ancestor = await runGit(
    workspacePath,
    ["merge-base", "--is-ancestor", headRevision, localMainRef],
    { allowFailure: true },
  );
  if (ancestor.code === 0) return true;
  const mainTree = await runGit(primaryPath, ["rev-parse", `${mainRevision}^{tree}`], {
    allowFailure: true,
  });
  if (mainTree.code !== 0) return false;
  const merged = await runGit(
    primaryPath,
    ["merge-tree", "--write-tree", localMainRef, headRevision],
    { allowFailure: true },
  );
  if (merged.code !== 0) return false;
  const resultTree = merged.stdout.trim().split("\n")[0]?.trim() ?? "";
  if (!/^[0-9a-f]{40,64}$/.test(resultTree)) return false;
  return resultTree === mainTree.stdout.trim();
}

/** Fast-forward the primary checkout to `base` only when it is on its principal branch and clean. */
async function fastForwardPrimary(
  primary: string,
  principal: string,
  base: string,
): Promise<boolean> {
  const head = await runGit(primary, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true });
  if (head.code !== 0 || head.stdout.trim() !== principal) return false;
  try {
    const facts = await collectWorkState(defaultGitOps, primary, null);
    if (facts.dirty || facts.untracked || facts.conflicted) return false;
  } catch {
    return false;
  }
  const before = await runGit(primary, ["rev-parse", "HEAD"], { allowFailure: true });
  const merged = await runGit(primary, ["merge", "--ff-only", base], { allowFailure: true });
  if (merged.code !== 0) return false;
  const after = await runGit(primary, ["rev-parse", "HEAD"], { allowFailure: true });
  return before.stdout.trim() !== after.stdout.trim();
}

function leaseIsAlive(workspaceId: string, dbPath: string): boolean {
  try {
    const lease = getLease(workspaceId, { dbPath });
    if (lease === null) return false;
    return isOwnerAlive({ pid: lease.ownerPid, startMarker: lease.ownerStartMarker });
  } catch {
    return true;
  }
}

/** Run `fn` over `items` with at most `limit` in flight, keeping the input order. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
