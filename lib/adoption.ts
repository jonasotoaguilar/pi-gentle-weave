/**
 * Adoption by effect (I6; specs S4, S7, S10).
 *
 * A worktree can appear without this plugin — the model runs `git worktree add` through `bash`, or
 * the user does it in another terminal. This module detects such worktrees by comparing Git's
 * worktree list with the baseline recorded at session start (`state.knownWorktrees`, realpaths)
 * and registers each new one in place as a root workspace of this repository: never renamed,
 * moved or recreated, and never taking a writer lease or setting a pending move. The home is
 * still decided by the first write (the ODD route's rule 3); adoption only registers and tells
 * the model the worktree may be read and edited freely.
 *
 * Registration mirrors `adoptExternalWorktree`'s steps (repository lock, identity marker,
 * journal, intent then created) but records provenance `adopted`, which that function does not
 * offer: it hardcodes `external` for delegation registrations. Every failure is swallowed and
 * reported once through `state.notified`-style dedupe; this scan never throws.
 */

import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { PiNotice } from "./api.ts";
import { listWorktrees, type WorktreeInfo } from "./git/index.ts";
import { AdoptionRefusedError, adoptExternalWorktree } from "./lifecycle/index.ts";
import type { RuntimeState } from "./runtime.ts";
import type { WorkspaceRecord } from "./types.ts";

/** The slice of the host adoption needs: Gentle Shell registration plus the notice port. */
export interface AdoptionHostPort {
  appendEntry?(type: string, data: unknown): void;
  emit?(name: string, data: unknown): void;
  /** Interim notice port; the extension forwards it to `ctx.ui.notify`. */
  notify?(notice: PiNotice): void;
}

export interface ScanForAdoptedWorktreesInput {
  state: RuntimeState;
  host: AdoptionHostPort;
  /** Directory to list worktrees from (any checkout of this repository works). */
  cwd: string;
}

export interface AdoptionScanResult {
  /** Workspaces adopted by this scan, in Git listing order. */
  adopted: WorkspaceRecord[];
  /** Notices emitted by this scan (already deduped through `state.notified`). */
  notices: PiNotice[];
  /** Swallowed failure messages: scan errors, registration failures, per-entry refusals. */
  errors: string[];
}

/** The session custom-entry type the host `session_worktree_register` tool writes. */
export const SESSION_WORKTREE_ENTRY = "gentle-pi.session-worktree/v1";
const SESSION_WORKTREE_CHANGED = "gentle-pi:session-worktree-changed";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Canonical (realpath) form of a path, falling back to the resolved absolute path. */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/**
 * Whether an adoption scan is due at `agent_settled` (I6 cheap check): only when a `bash` call
 * in this turn could have created a worktree, or when a primary session had any tool activity.
 * The flags are set by the `tool_call` handler and cleared at `agent_settled`.
 */
export function adoptionScanDue(state: RuntimeState): boolean {
  if (state.bashTouched === true) return true;
  return state.binding.kind === "primary" && state.toolTouched === true;
}

function reportOnce(
  state: RuntimeState,
  host: AdoptionHostPort,
  notices: PiNotice[],
  key: string,
  notice: PiNotice,
): void {
  if (state.notified.has(key)) return;
  state.notified.add(key);
  notices.push(notice);
  try {
    host.notify?.(notice);
  } catch {
    // A broken notice port must not fail the scan; the dedupe key still records the report.
  }
}

/** Whether `canonical`/`adminDir` already belongs to a registered workspace of this repository. */
function isRegistered(
  state: RuntimeState,
  canonical: string,
  adminDir: string | null,
  extraCanonicals: ReadonlySet<string>,
): boolean {
  if (extraCanonicals.has(canonical)) return true;
  const workspaces =
    state.registry?.workspaces.list(
      state.repository === null ? {} : { repositoryId: state.repository.id },
    ) ?? [];
  return workspaces.some(
    (workspace) =>
      canonicalPath(workspace.path) === canonical ||
      (adminDir !== null && workspace.gitAdminDir === adminDir),
  );
}

/**
 * Register one new worktree in place, reusing `adoptExternalWorktree` (the same repository lock,
 * identity marker and journal) with provenance `adopted`. Returns null when the worktree turned
 * out to be managed already, which is a concurrent registration and not an error.
 */
async function registerAdopted(
  state: RuntimeState,
  canonical: string,
): Promise<WorkspaceRecord | null> {
  const registry = state.registry as NonNullable<RuntimeState["registry"]>;
  const repository = state.repository as NonNullable<RuntimeState["repository"]>;
  try {
    return await adoptExternalWorktree({
      registry,
      config: state.config,
      lockDir: state.stateDir,
      repoPath: repository.primaryPath,
      path: canonical,
      provenance: "adopted",
    });
  } catch (error) {
    if (error instanceof AdoptionRefusedError && error.message.includes("already managed")) {
      return null;
    }
    throw error;
  }
}

/** Gentle Shell registration for one adopted root, once per root per session; failures swallowed. */
function registerWithGentleShell(
  state: RuntimeState,
  host: AdoptionHostPort,
  canonical: string,
  errors: string[],
): void {
  state.registeredRoots ??= new Set<string>();
  if (state.registeredRoots.has(canonical)) return;
  state.registeredRoots.add(canonical);
  try {
    host.appendEntry?.(SESSION_WORKTREE_ENTRY, {
      sessionId: state.sessionId,
      root: canonical,
      evidence: "pi-workspaces",
    });
  } catch (error) {
    errors.push(errorMessage(error));
  }
  try {
    host.emit?.(SESSION_WORKTREE_CHANGED, { sessionId: state.sessionId });
  } catch (error) {
    errors.push(errorMessage(error));
  }
}

/**
 * Adopt every worktree that appeared since the baseline, in place. Idempotent: registered
 * workspaces, baseline worktrees, the primary checkout and prunable/missing paths are skipped,
 * and realpath-equal aliases (a symlink spelling) collapse to one registration.
 */
export async function scanForAdoptedWorktrees(
  input: ScanForAdoptedWorktreesInput,
): Promise<AdoptionScanResult> {
  const { state, host, cwd } = input;
  const adopted: WorkspaceRecord[] = [];
  const notices: PiNotice[] = [];
  const errors: string[] = [];

  // No registry means the session is outside any Git repository (the guards and the whole system
  // stay inactive there): there is nothing to adopt and nothing to warn about.
  if (state.registry === null || state.repository === null) {
    return { adopted, notices, errors };
  }

  // A directory that no longer exists (project moved or renamed mid-session) is not a scan
  // failure worth a warning: there is nothing to adopt there.
  if (!existsSync(cwd)) {
    return { adopted, notices, errors };
  }
  let entries: WorktreeInfo[];
  try {
    entries = await listWorktrees(cwd);
  } catch (error) {
    const message = errorMessage(error);
    errors.push(message);
    reportOnce(state, host, notices, `adoption-scan-failed:${message}`, {
      kind: "warning",
      message: `pi-workspaces: adoption scan failed (${message}); continuing without adopting new worktrees.`,
    });
    return { adopted, notices, errors };
  }

  const primary = canonicalPath(state.repository.primaryPath);
  const baseline = new Set([...(state.knownWorktrees ?? [])].map(canonicalPath));
  const seen = new Set<string>();
  const listed = new Set<string>();
  const failed = new Set<string>();

  for (const entry of entries) {
    if (entry.bare || entry.prunable) continue;
    // A null admin dir is the primary checkout (or a path Git can no longer enter).
    if (entry.adminDir === null) continue;
    const canonical = canonicalPath(entry.path);
    if (!existsSync(canonical)) continue;
    listed.add(canonical);
    if (canonical === primary || seen.has(canonical)) continue;
    seen.add(canonical);
    if (baseline.has(canonical)) continue;
    if (
      isRegistered(
        state,
        canonical,
        entry.adminDir,
        new Set(adopted.map((w) => canonicalPath(w.path))),
      )
    ) {
      continue;
    }

    let workspace: WorkspaceRecord | null;
    try {
      workspace = await registerAdopted(state, canonical);
    } catch (error) {
      const message = errorMessage(error);
      errors.push(message);
      failed.add(canonical);
      reportOnce(state, host, notices, `adoption-failed:${canonical}:${message}`, {
        kind: "warning",
        message: `pi-workspaces: adopting ${canonical} failed (${message}); continuing.`,
      });
      continue;
    }
    if (workspace === null) continue;
    adopted.push(workspace);

    const branch = entry.branch ?? "detached";
    reportOnce(state, host, notices, `adopted:${canonical}`, {
      kind: "info",
      message: `${canonical} was created outside pi-workspaces and was registered for this session (branch ${branch}); read and edit there freely.`,
    });
    registerWithGentleShell(state, host, canonical, errors);
  }

  // Refresh the baseline to what Git lists now, minus entries whose adoption failed so a later
  // scan retries them instead of treating them as seen at session start.
  const known = new Set(listed);
  for (const path of failed) known.delete(path);
  state.knownWorktrees = known;

  return { adopted, notices, errors };
}
