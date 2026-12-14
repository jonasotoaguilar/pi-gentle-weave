/**
 * Merge cycle: keep the base current and retire the worktrees whose work already landed.
 *
 * One check per project, shared by every session on it: the first session that asks after the TTL
 * runs it, the rest reuse the window. It does, in order:
 *
 * 1. `git fetch --prune` on the primary checkout, best effort.
 * 2. Fast-forward only: if the primary checkout is on its principal branch and clean, it is
 *    fast-forwarded to the fetched ref. A diverged or dirty checkout is left exactly as it is.
 * 3. Every active worktree of the project whose branch is contained in that ref (the only local
 *    proof a branch is merged) and whose tree is clean, with no live writer lease and not the bound
 *    workspace, is removed through the guarded lifecycle removal. Its branch and its conversations
 *    stay.
 *
 * Nothing here guesses: a branch Git cannot prove merged is never retired, and elapsed time is
 * never used as evidence.
 */

import { defaultBranchRef } from "./git/default-branch.ts";
import { runGit } from "./git/runner.ts";
import { statusFacts } from "./git/status.ts";
import { removeWorkspace } from "./lifecycle/removal.ts";
import { getLease, isOwnerAlive } from "./registry/index.ts";
import type { RuntimeState } from "./runtime.ts";

/** How long one project's check is reused before another session may run it again. */
const TTL_MS = 5 * 60_000;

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
  /** Contact the remote (fetch) before comparing. The start check runs without it. */
  fetch?: boolean;
  now?: () => number;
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
  const run = runMergeCycle(state, input.fetch !== false).finally(() => {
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

async function runMergeCycle(state: RuntimeState, fetch: boolean): Promise<MergeCycleOutcome> {
  const repository = state.repository;
  const registry = state.registry;
  const outcome: MergeCycleOutcome = { fetched: false, fastForwarded: false, removed: [] };
  if (repository === null || registry === null) return outcome;
  const primary = repository.primaryPath;

  if (fetch) {
    const fetched = await runGit(primary, ["fetch", "--prune"], { allowFailure: true });
    outcome.fetched = fetched.code === 0;
  }

  const base = await defaultBranchRef(primary, state.config).catch(() => null);
  if (base === null) return outcome;
  // The local branch name the base ref points at (`origin/main` and `main` are the same branch).
  const principal = base.includes("/") ? base.slice(base.lastIndexOf("/") + 1) : base;

  outcome.fastForwarded = await fastForwardPrimary(primary, principal, base);

  const currentId = state.binding.kind === "managed" ? state.binding.workspace.id : null;
  const roots = registry.workspaces
    .list({ repositoryId: repository.id, kind: "root" })
    .filter((workspace) => workspace.lifecycle === "active");

  for (const workspace of roots) {
    if (workspace.id === currentId) continue;
    if (leaseIsAlive(workspace.id, registry.dbPath)) continue;
    // A worktree born from the base and never worked in has its tip at the base commit: it is
    // trivially an ancestor of main and has no work to retire. Skip it.
    const head = await runGit(workspace.path, ["rev-parse", "HEAD"], { allowFailure: true });
    if (head.code !== 0) continue;
    if (workspace.baseRevision !== null && head.stdout.trim() === workspace.baseRevision) continue;
    const merged = await runGit(workspace.path, ["merge-base", "--is-ancestor", "HEAD", base], {
      allowFailure: true,
    });
    if (merged.code !== 0) continue;
    try {
      const facts = await statusFacts(workspace.path);
      if (facts.dirty || facts.untracked || facts.conflicted) continue;
    } catch {
      continue;
    }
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

/** Fast-forward the primary checkout to `base` only when it is on its principal branch and clean. */
async function fastForwardPrimary(
  primary: string,
  principal: string,
  base: string,
): Promise<boolean> {
  const head = await runGit(primary, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true });
  if (head.code !== 0 || head.stdout.trim() !== principal) return false;
  try {
    const facts = await statusFacts(primary);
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
