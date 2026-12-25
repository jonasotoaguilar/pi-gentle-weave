/**
 * Merge cycle: keep the base current and retire the worktrees whose work already landed.
 *
 * One check per project, shared by every session on it: the first session that asks after the TTL
 * runs it, the rest reuse the window. It does, in order:
 *
 * 1. `git fetch --prune` on the primary checkout, best effort.
 * 2. Fast-forward only, and only for the session's own repository: if its primary checkout is
 *    on its principal branch with no tracked dirty/conflicted paths, it is fast-forwarded to
 *    the fetched ref (untracked files alone do not block it; git refuses when one would be
 *    overwritten). A diverged or tracked-dirty checkout is left exactly as it is, and another
 *    registered project's primary
 *    checkout is never moved — those projects are proven against fresh origin refs read-only.
 * 3. Every active root workspace of every registered project is considered for auto-close only
 *    when all hold: its associated ODD is finished by commit-SHA evidence (`lib/odd/parse.ts`)
 *    — or it carries no ODD association at all (adopted root) — its HEAD work already landed
 *    in the principal branch (the branch tip, which is the worktree HEAD, is reachable from
 *    the freshest principal ref, or the actual worktree HEAD is equivalent by ancestry or
 *    merge-tree tree equality for squash/rebase merges; ODD-listed SHAs alone never close a
 *    workspace), and every safety guard passes (not bound/current, no live lease or
 *    agent-status, clean tree and no ignored content provisioning did not put there, no active
 *    children, no pending/integrating/conflict/failed integrations, no pending move or
 *    reconciliation, provenance not external/unmanaged/primary). A root whose directory is
 *    already gone retires through the absent-directory removal path on the same merged proof
 *    (branch tip covered by the principal ref); ignored provisioned artifacts are decided by
 *    the recorded provisioning footprint (`lib/provision/artifacts.ts`).
 *
 * Nothing here guesses: elapsed time is never evidence, and a close keeps the branch, the ODD
 * record and all session associations.
 */

import { type AgentStatusEntry, listAgentStatusEntries } from "./agent-status.ts";
import {
  defaultBranchRef,
  localPrincipalBranch,
  principalBranchName,
} from "./git/default-branch.ts";
import { runGit } from "./git/runner.ts";
import { isActiveChild, UNSETTLED_INTEGRATION_STATUSES } from "./lifecycle/blockers.ts";
import { canonicalPath, directoryExists } from "./lifecycle/env.ts";
import { defaultGitOps } from "./lifecycle/gitops.ts";
import { removeWorkspace } from "./lifecycle/removal.ts";
import { collectWorkState } from "./lifecycle/workstate.ts";
import { progressAllTasksDone, readWorkspaceOdd, workspaceOddPath } from "./odd/index.ts";
import { nonProvisionedIgnoredPaths } from "./provision/index.ts";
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

/** How many projects' cycles may run at once across every caller in this process. */
const MAX_CONCURRENT_PROJECTS = 4;

let activeProjects = 0;
const projectWaiters: Array<() => void> = [];

/**
 * Run one project's cycle inside the cross-project bound. A released slot passes straight to
 * the oldest waiter, so the number of running cycles never exceeds the bound.
 */
async function withProjectSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeProjects >= MAX_CONCURRENT_PROJECTS) {
    await new Promise<void>((resolve) => projectWaiters.push(resolve));
  } else {
    activeProjects += 1;
  }
  try {
    return await run();
  } finally {
    const next = projectWaiters.shift();
    if (next !== undefined) next();
    else activeProjects -= 1;
  }
}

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

/**
 * Run the cycle for every registered project, at most once per TTL per project across every
 * session, with at most `MAX_CONCURRENT_PROJECTS` project cycles running at once. The session's
 * own project is always included (even if a stale registry listing
 * missed it); the current/associated workspace skip applies only to that project.
 */
export async function maybeRunMergeCycle(
  input: RunMergeCycleInput,
): Promise<MergeCycleOutcome | null> {
  const { state } = input;
  const sessionRepository = state.repository;
  const registry = state.registry;
  if (registry === null) return null;
  const now = input.now ?? (() => Date.now());
  const listed = registry.repositories.list();
  // A session that started outside any Git repository has no session repository, but the scan
  // still runs over every registered project; no project is then the session's own, so none of
  // their primary checkouts may be fast-forwarded and no current/associated skip applies.
  const repositories =
    sessionRepository === null ||
    listed.some((repository) => repository.id === sessionRepository.id)
      ? listed
      : [
          {
            id: sessionRepository.id,
            commonDir: sessionRepository.commonDir,
            primaryPath: sessionRepository.primaryPath,
            createdAt: 0,
          },
          ...listed,
        ];
  const runs: Promise<MergeCycleOutcome>[] = [];
  for (const repository of repositories) {
    const window = windows.get(repository.primaryPath) ?? {
      lastCheck: 0,
      sessions: new Set<string>(),
      inflight: null,
    };
    window.sessions.add(state.sessionId);
    windows.set(repository.primaryPath, window);
    // One run per project at a time: a second caller waits on the same promise instead of racing
    // the lifecycle locks of the worktree the first one is removing.
    if (window.inflight !== null) {
      runs.push(window.inflight);
      continue;
    }
    if (input.force !== true && now() - window.lastCheck < TTL_MS) continue;
    window.lastCheck = now();
    const run = withProjectSlot(() =>
      runMergeCycleForRepository(
        state,
        repository,
        input.fetch !== false,
        now(),
        input.agentStatus,
        input.configHome,
        sessionRepository !== null && repository.id === sessionRepository.id,
      ),
    ).finally(() => {
      if (window.inflight === run) window.inflight = null;
    });
    window.inflight = run;
    runs.push(run);
  }
  if (runs.length === 0) return null;
  const outcomes = await Promise.all(runs);
  const removed: string[] = [];
  const seen = new Set<MergeCycleOutcome>();
  for (const outcome of outcomes) {
    if (seen.has(outcome)) continue;
    seen.add(outcome);
    removed.push(...outcome.removed);
  }
  return {
    fetched: outcomes.some((outcome) => outcome.fetched),
    fastForwarded: outcomes.some((outcome) => outcome.fastForwarded),
    removed,
  };
}

/**
 * A closing session leaves every window it joined (it scanned every registered project);
 * a window dies with its last session. `repositoryPath` is retained for existing callers.
 */
export function releaseMergeCycle(repositoryPath: string, sessionId: string): void {
  void repositoryPath;
  for (const [path, window] of windows) {
    window.sessions.delete(sessionId);
    if (window.sessions.size === 0) windows.delete(path);
  }
}

async function runMergeCycleForRepository(
  state: RuntimeState,
  repository: { id: string; primaryPath: string },
  fetch: boolean,
  at: number,
  injectedStatus: RunMergeCycleInput["agentStatus"],
  configHome: string | undefined,
  isSessionRepository: boolean,
): Promise<MergeCycleOutcome> {
  const registry = state.registry;
  const outcome: MergeCycleOutcome = { fetched: false, fastForwarded: false, removed: [] };
  if (registry === null) return outcome;
  const primary = repository.primaryPath;

  if (fetch) {
    const fetched = await runGit(primary, ["fetch", "--prune"], { allowFailure: true });
    outcome.fetched = fetched.code === 0;
  }

  const localMain = await localPrincipalBranch(primary, state.config).catch(() => null);
  const principal =
    localMain ?? (await principalBranchName(primary, state.config).catch(() => null));
  if (principal === null) return outcome;
  // Only the session's own repository may fast-forward its primary checkout. Another
  // registered project's checkout is left exactly as it is; its workspaces are proven against
  // the fresh origin refs below, read-only.
  if (isSessionRepository && localMain !== null) {
    const baseRef = await defaultBranchRef(primary, state.config).catch(() => localMain);
    outcome.fastForwarded = await fastForwardPrimary(primary, localMain, baseRef);
  }
  const proofRefs = await resolvePrincipalProofRefs(primary, principal, localMain !== null);
  if (proofRefs.length === 0) return outcome;

  // Only the session's own project has a current/associated workspace to protect; every other
  // registered project's worktrees are judged on the same guards below.
  const currentId =
    isSessionRepository && state.binding.kind === "managed" ? state.binding.workspace.id : null;
  const associatedId = isSessionRepository
    ? registry.associations.currentWorkspaceForSession(state.sessionId)
    : null;
  const statusEntries =
    injectedStatus === undefined
      ? listAgentStatusEntries({
          ...(configHome === undefined ? {} : { configHome }),
          now: at,
        })
      : Array.isArray(injectedStatus)
        ? injectedStatus
        : [...injectedStatus.values()];
  // Agent-status cwds are canonicalized once here for the whole cycle, not once per
  // workspace: the per-workspace probe below only compares canonical strings in a set.
  const liveAgentCwds = new Set<string>();
  for (const entry of statusEntries) {
    if (entry.pid !== null && !isProcessAlive(entry.pid)) continue;
    try {
      liveAgentCwds.add(await canonicalPath(entry.cwd));
    } catch {
      liveAgentCwds.add(entry.cwd);
    }
  }
  const roots = registry.workspaces.list({ repositoryId: repository.id, kind: "root" }).filter(
    (workspace) =>
      workspace.creationState === "created" &&
      // A root reconciliation marked `missing` (its directory vanished before the session
      // started) still retires through the absent-directory path on branch proof alone.
      (workspace.lifecycle === "active" || workspace.lifecycle === "missing"),
  );
  const canonicalPrimary = roots.length === 0 ? primary : await canonicalPath(primary);

  // The read-only probes run a few at a time: one git process after another added up to a
  // visible pause on a project with many worktrees. Removals stay serial, because each takes the
  // repository's lifecycle lock.
  const retired = await mapLimit(roots, PROBE_CONCURRENCY, async (workspace) => {
    if (workspace.id === currentId || workspace.id === associatedId) return null;
    if (workspace.provenance === "external") return null;
    const canonicalWorkspace = await canonicalPath(workspace.path);
    if (canonicalWorkspace === canonicalPrimary) return null;
    if (workspace.pendingMove !== null) return null;
    if (leaseIsAlive(workspace.id, registry.dbPath)) return null;
    if (liveAgentCwds.has(canonicalWorkspace)) return null;
    if (registry.workspaces.list({ parentWorkspaceId: workspace.id }).some(isActiveChild)) {
      return null;
    }
    if (hasOutstandingIntegrations(registry, workspace)) return null;
    let directoryPresent: boolean;
    try {
      directoryPresent = await directoryExists(workspace.path);
    } catch {
      return null;
    }
    let headRevision: string | null = null;
    if (directoryPresent) {
      // A worktree born from the base and never worked in has its tip at the base commit: it is
      // trivially an ancestor of main and has no work to retire. Skip it.
      const head = await runGit(workspace.path, ["rev-parse", "HEAD"], { allowFailure: true });
      if (head.code !== 0) return null;
      headRevision = head.stdout.trim();
      // Born-from-the-base skip: only for workspaces carrying an ODD association. A root with
      // no ODD association (adopted: its base was recorded at adoption, after its work landed)
      // retires on clean + merged proof even when head equals the recorded base.
      if (
        workspaceOddPath(workspace) !== null &&
        workspace.baseRevision !== null &&
        headRevision === workspace.baseRevision
      ) {
        return null;
      }
      try {
        const facts = await collectWorkState(
          defaultGitOps,
          workspace.path,
          workspace.baseRevision,
          primary,
        );
        if (facts.dirty || facts.untracked || facts.conflicted) return null;
        // Ignored files provisioning put there (dependency dirs, allowlisted copies, platform
        // markers) never block; ignored user content provisioning did not create still does.
        if (
          (
            await nonProvisionedIgnoredPaths(facts.notBackedUp, workspace, state.config, {
              primaryPath: primary,
            })
          ).length > 0
        ) {
          return null;
        }
      } catch {
        return null;
      }
    } else if (
      workspaceOddPath(workspace) !== null &&
      workspace.baseRevision !== null &&
      workspace.branch !== null
    ) {
      // The directory is already gone, so no HEAD probe is possible: a branch still sitting at
      // its birth base never held work to retire. Scoped exactly like the present-directory
      // probe above: only ODD-associated workspaces are skipped this way, so an eligible
      // absent adopted root (no ODD association; its base was recorded at adoption, after its
      // work landed) retires on the branch proof even when tip equals the recorded base.
      const tip = await runGit(
        primary,
        ["rev-parse", "--verify", "--quiet", `refs/heads/${workspace.branch}^{commit}`],
        { allowFailure: true },
      );
      if (tip.code === 0 && tip.stdout.trim() === workspace.baseRevision) return null;
    }
    // An ODD association whose document is missing, unreadable or pending keeps blocking
    // (fail closed). A workspace with no ODD association at all (adopted root) needs no ODD
    // proof: cleanliness and the merged proof below decide.
    if (workspaceOddPath(workspace) !== null) {
      const parsed = await readWorkspaceOdd(workspace, { repositoryPath: primary });
      if (parsed === null || !progressAllTasksDone(parsed.progress)) return null;
    }
    // The ODD-listed commit SHAs are never sufficient on their own: a later unmerged commit
    // on the workspace branch must keep it open. Closing requires the worktree's HEAD work
    // itself to be integrated (branch tip checked against HEAD, or HEAD ancestry/tree equality).
    // With no directory left, only the branch tip can carry that proof.
    let merged = false;
    for (const proofRef of proofRefs) {
      merged =
        headRevision !== null
          ? (await branchCommitsInLocalMain(workspace.branch, headRevision, proofRef, primary)) ||
            (await worktreeInLocalMain(workspace.path, proofRef, primary))
          : await branchCommitsCoveredByProof(workspace.branch, proofRef, primary);
      if (merged) break;
    }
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

/**
 * The freshest principal ref(s) the merged proofs compare against. After a fetch, a PR merged
 * on the remote advances `origin/<principal>` even when the local principal could not be
 * fast-forwarded (dirty, detached or another branch checked out in the primary). When one ref
 * is an ancestor of the other the descendant is the freshest; when they diverged either
 * principal lineage may carry the proof. The primary checkout's files and HEAD are never moved
 * for this: only the read-only proofs below use these refs.
 */
async function resolvePrincipalProofRefs(
  primary: string,
  principal: string,
  hasLocal: boolean,
): Promise<string[]> {
  const localRef = `refs/heads/${principal}`;
  const remoteRef = `refs/remotes/origin/${principal}`;
  const localSha = hasLocal ? await verifiedRef(primary, localRef) : null;
  const remoteSha = await verifiedRef(primary, remoteRef);
  if (localSha === null && remoteSha === null) return [];
  if (localSha === null) return [remoteRef];
  if (remoteSha === null || remoteSha === localSha) return [localRef];
  if (await isAncestor(primary, localSha, remoteSha)) return [remoteRef];
  if (await isAncestor(primary, remoteSha, localSha)) return [localRef];
  return [localRef, remoteRef];
}

async function verifiedRef(path: string, ref: string): Promise<string | null> {
  const result = await runGit(path, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    allowFailure: true,
  });
  if (result.code !== 0) return null;
  const sha = result.stdout.trim();
  return sha === "" ? null : sha;
}

async function isAncestor(path: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await runGit(path, ["merge-base", "--is-ancestor", ancestor, descendant], {
    allowFailure: true,
  });
  return result.code === 0;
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

/**
 * Whether every commit of the branch is reachable from the principal ref, without a worktree
 * HEAD to tie the tip to. Used only when the worktree directory is already absent, so the
 * branch is the only remaining proof of where its work landed; a missing branch proves nothing.
 */
async function branchCommitsCoveredByProof(
  branch: string | null,
  proofRef: string,
  primaryPath: string,
): Promise<boolean> {
  if (branch === null || branch.trim() === "") return false;
  // Fully qualified: a same-name tag must never supply branch proof.
  const branchRef = `refs/heads/${branch}`;
  const tip = await runGit(
    primaryPath,
    ["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`],
    { allowFailure: true },
  );
  if (tip.code !== 0 || tip.stdout.trim() === "") return false;
  const result = await runGit(primaryPath, ["rev-list", branchRef, "--not", proofRef], {
    allowFailure: true,
  });
  return result.code === 0 && result.stdout.trim() === "";
}

/**
 * Whether every commit of the workspace's branch is already reachable from the principal ref.
 * This is the branch-commit comparison the auto-close uses when the branch still exists, and
 * it only counts when the branch tip is the worktree's HEAD: commits the branch carries beyond
 * HEAD are kept with the branch, but work sitting on HEAD beyond the branch tip is unmerged
 * worktree work and must not close on the branch proof alone.
 */
async function branchCommitsInLocalMain(
  branch: string | null,
  headRevision: string,
  proofRef: string,
  primaryPath: string,
): Promise<boolean> {
  if (branch === null || branch.trim() === "" || headRevision === "") return false;
  // Fully qualified: a same-name tag must never supply branch proof.
  const branchRef = `refs/heads/${branch}`;
  const tip = await runGit(
    primaryPath,
    ["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`],
    {
      allowFailure: true,
    },
  );
  if (tip.code !== 0 || tip.stdout.trim() !== headRevision) return false;
  const result = await runGit(primaryPath, ["rev-list", branchRef, "--not", proofRef], {
    allowFailure: true,
  });
  return result.code === 0 && result.stdout.trim() === "";
}

/**
 * Whether the actual worktree HEAD is already contained in the principal ref, either by ancestry
 * or by squash/rebase equivalence: merging the principal with HEAD is a tree no-op equal to the
 * principal's tree.
 */
export async function worktreeInLocalMain(
  workspacePath: string,
  proofRef: string,
  primaryPath: string,
): Promise<boolean> {
  const main = await runGit(primaryPath, ["rev-parse", "--verify", "--quiet", proofRef], {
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
    ["merge-base", "--is-ancestor", headRevision, proofRef],
    { allowFailure: true },
  );
  if (ancestor.code === 0) return true;
  const mainTree = await runGit(primaryPath, ["rev-parse", `${mainRevision}^{tree}`], {
    allowFailure: true,
  });
  if (mainTree.code !== 0) return false;
  const merged = await runGit(primaryPath, ["merge-tree", "--write-tree", proofRef, headRevision], {
    allowFailure: true,
  });
  if (merged.code !== 0) return false;
  const resultTree = merged.stdout.trim().split("\n")[0]?.trim() ?? "";
  if (!/^[0-9a-f]{40,64}$/.test(resultTree)) return false;
  return resultTree === mainTree.stdout.trim();
}

/**
 * Fast-forward the primary checkout to `base` only when it is on its principal branch and has no
 * tracked dirty or conflicted paths. Untracked files alone never block it: `git merge --ff-only`
 * refuses safely (leaving the checkout untouched) when an untracked path would be overwritten,
 * and non-colliding untracked files survive a successful fast-forward.
 */
async function fastForwardPrimary(
  primary: string,
  principal: string,
  base: string,
): Promise<boolean> {
  const head = await runGit(primary, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true });
  if (head.code !== 0 || head.stdout.trim() !== principal) return false;
  try {
    const facts = await collectWorkState(defaultGitOps, primary, null);
    if (facts.dirty || facts.conflicted) return false;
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
