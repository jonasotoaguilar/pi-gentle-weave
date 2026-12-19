/**
 * Action wiring of the `/workspace` manager (PRD 4.6) to the lifecycle, session and cleanup cores.
 *
 * Every method returns a result value: a failure is reported by the manager and never thrown into
 * the TUI. Session resumption and conversation naming depend on Pi APIs this integration surface
 * does not expose, so they degrade to a readable message instead of pretending to work.
 */

import { existsSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { listAgentStatusEntries } from "../agent-status.ts";
import type { CleanupPreview } from "../cleanup/index.ts";
import { describePreview, describeWorktreeRemoval, loadCleanupEngine } from "../cleanup-host.ts";
import { WorkspaceBlockedError } from "../lifecycle/index.ts";
import { discardRetained, inspectRetained, integrateRetained } from "../reconcile/index.ts";
import {
  getLease,
  isOwnerAlive,
  isProcessAlive,
  processStartMarker,
  releaseLease,
  takeLease,
} from "../registry/index.ts";
import { restoreWorkspace as restoreWorkspaceWithRuntime } from "../restore.ts";
import type { RuntimeState } from "../runtime.ts";
import { errorMessage } from "./errors.ts";

function _subjectOf(
  registry: { workspaces: { get(id: string): { displayName: string } | null } } | null,
  workspaceId: string,
): string {
  return registry?.workspaces.get(workspaceId)?.displayName ?? "that workspace";
}

import { loadManagerData } from "./loader.ts";
import type {
  ActionResult,
  CleanupActionResult,
  CleanupMode,
  CleanupScope,
  ManagerActions,
} from "./types.ts";

export const SESSION_SWITCH_UNAVAILABLE =
  "resuming a conversation needs Pi's native session switch, which this build does not provide; start Pi in the workspace directory and use /resume, or open /workspace again there.";

export const SESSION_RENAME_UNAVAILABLE =
  "renaming a conversation needs Pi's native session rename API, which this integration surface does not expose; rename it from Pi's session list.";

function message(error: unknown): string {
  return `pi-workspaces: ${errorMessage(error)}`;
}

/**
 * The real registry workspace id behind a panel target: a per-ODD row id is
 * `<workspaceId>#<oddPath>`, and worktree-targeting actions must never use the row-unique
 * form. Unmanaged targets (`unmanaged:<path>`) pass through untouched.
 */
function targetWorkspaceId(target: string): string {
  if (target.startsWith("unmanaged:")) return target;
  const hash = target.indexOf("#");
  return hash === -1 ? target : target.slice(0, hash) || target;
}

/** Plain words for a refused workspace operation, naming the workspace by its name. */
const BLOCKER_WORDS: Readonly<Record<string, string>> = {
  "active-lease": "another live session is working in it",
  "unknown-process-state": "its writer lease belongs to a process that cannot be verified",
  "active-children": "it still has delegated work running",
  "pending-integration": "a retained worker result is waiting for your decision",
  "pending-move": "a session move is still in flight",
  "unresolved-reconciliation": "a worktree move needs your confirmation first",
  "provenance:external": "it was created outside this extension",
  "unknown-worktree": "Git no longer lists it as a worktree",
  "unknown-work-state": "its working state could not be read",
  "primary-checkout": "the primary checkout is protected",
};

function _blockedMessage(error: unknown, subject: string, verb: string): string | null {
  if (!(error instanceof WorkspaceBlockedError)) return null;
  const reasons = error.blockers.map((blocker) => BLOCKER_WORDS[blocker.code] ?? blocker.detail);
  return `pi-workspaces: cannot ${verb} ${subject}: ${reasons.join("; ")}.`;
}

/**
 * Absolute ODD file to focus: the workspace's own worktree copy (even when the worktree is
 * closed and the file only lives on its kept branch), falling back to the primary checkout only
 * when the workspace path is unknown. Never prefer an unrelated same-named primary file.
 */
export function resolveOddTarget(
  oddPath: string,
  workspacePath: string | null,
  primaryPath: string,
): string {
  if (isAbsolute(oddPath)) return oddPath;
  return workspacePath !== null ? join(workspacePath, oddPath) : join(primaryPath, oddPath);
}

const UNAVAILABLE: ActionResult = {
  ok: false,
  message: "pi-workspaces: workspace state is unavailable for this session.",
};

/** Worktree directories of fresh, living Pi sessions (current or another); cleanup skips them. */
function liveSessionPaths(): string[] {
  const paths = new Set<string>();
  for (const entry of listAgentStatusEntries()) {
    if (entry.pid !== null && !isProcessAlive(entry.pid)) continue;
    if (entry.cwd.length > 0) paths.add(entry.cwd);
  }
  return [...paths];
}

/** Whether a fresh living Pi session other than this one is running in the directory. */
function foreignLiveSessionAt(directory: string, sessionId: string): boolean {
  let target = directory;
  try {
    target = realpathSync(directory);
  } catch {
    target = resolve(directory);
  }
  for (const entry of listAgentStatusEntries()) {
    if (entry.pid !== null && !isProcessAlive(entry.pid)) continue;
    if (entry.sessionId !== null && entry.sessionId === sessionId) continue;
    let entryPath = entry.cwd;
    try {
      entryPath = realpathSync(entry.cwd);
    } catch {
      entryPath = resolve(entry.cwd);
    }
    if (entryPath === target) return true;
  }
  return false;
}

/**
 * What the panel asks the command to do once its overlay is closed. Session replacement tears down
 * the runtime the overlay is drawn on, so the panel never switches by itself: it records the target
 * and the `/workspace` handler performs the switch with the context that owns `switchSession`.
 */
export interface ManagerControls {
  resume(sessionFile: string, label: string): void;
  startConversation(workspaceId: string, displayName: string): void;
  /** Record the ODD file to focus in `/odd` once the workspace panel closes. */
  openOdd?(oddPath: string): void;
  /** Record the candidate worktree to inspect in `/files` once the workspace panel closes. */
  openFiles?(childPath: string): void;
  /** False while a turn is running: the panel reads fine, switching conversations has to wait. */
  canSwitch?: (() => boolean) | undefined;
}

export const SWITCH_WHILE_BUSY =
  "pi-workspaces: a turn is running; finish or stop it before switching conversations. The panel stays open for everything else.";

export function createManagerActions(
  state: RuntimeState,
  controls?: ManagerControls,
): ManagerActions {
  const registry = state.registry;
  const repository = state.repository;
  const config = state.config;
  // A worktree created mid-session gains this session's association after the bootstrap binding
  // was classified, so the current workspace is derived from the registry association at load
  // time, falling back to the binding when the session has no association yet.
  const currentWorkspaceId = (): string | null =>
    registry?.associations.currentWorkspaceForSession(state.sessionId) ??
    (state.binding.kind === "managed" ? state.binding.workspace.id : null);

  async function load(allProjects = false) {
    return await loadManagerData({
      registry,
      repositoryId: repository?.id ?? null,
      sessionId: state.sessionId,
      currentWorkspaceId: currentWorkspaceId(),
      allProjects,
      now: () => Date.now(),
    });
  }

  async function decideIntegration(
    integrationId: string,
    action: "integrate" | "discard",
  ): Promise<ActionResult> {
    const missing = unavailable();
    if (missing !== null) return missing;
    if (registry === null) return UNAVAILABLE;
    try {
      const options = {
        registry,
        config,
        integrationId,
        stateDir: state.stateDir,
        lockDir: state.stateDir,
      };
      const decision =
        action === "integrate"
          ? await integrateRetained({ ...options, verifier: null })
          : await discardRetained(options);
      // A refused decision did not touch the parent, the child or any ref: show why.
      if (decision.refusedReason !== null) return { ok: false, message: decision.refusedReason };
      const child =
        decision.removedPath === null
          ? `child worktree kept: ${decision.childRetainedReason ?? "it was already removed"}`
          : `child worktree removed: ${decision.removedPath}`;
      return {
        ok: decision.applied || decision.status === "discarded",
        message: `${decision.action}: status ${decision.status}, ${decision.changedPaths.length} changed path${decision.changedPaths.length === 1 ? "" : "s"}; nothing was committed; ${child}.`,
      };
    } catch (error) {
      return { ok: false, message: message(error) };
    }
  }

  function unavailable(): ActionResult | null {
    if (registry === null) {
      return { ok: false, message: "pi-workspaces: the workspace registry is unavailable." };
    }
    if (repository === null) {
      return { ok: false, message: "pi-workspaces: the repository could not be resolved." };
    }
    return null;
  }

  const actions: ManagerActions = {
    /**
     * Takeover: the panel offers it only for a row another session holds and that session's
     * agent-status reports `idle`, and it never deletes a lease behind a live process. The
     * takeover writes a new, higher fencing generation for this session (`takeLease`), so the
     * displaced session keeps running but loses the right to write and is told so on its next
     * renewal. A holder whose liveness cannot be verified is replaced the same way, since the
     * generation, not the pid, is what fences a write.
     */
    async takeoverLease(rawWorkspaceId) {
      const workspaceId = targetWorkspaceId(rawWorkspaceId);
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      const workspace = registry.workspaces.get(workspaceId);
      if (workspace === null) {
        return { ok: false, message: `pi-workspaces: workspace ${workspaceId} is unknown.` };
      }
      let lease: ReturnType<typeof getLease>;
      try {
        lease = getLease(workspaceId, { dbPath: registry.dbPath });
      } catch (error) {
        return { ok: false, message: message(error) };
      }
      if (lease === null) {
        return {
          ok: false,
          message: `pi-workspaces: no lease is held for ${workspace.displayName}; nothing to take over.`,
        };
      }
      if (lease.ownerSessionId === state.sessionId) {
        return {
          ok: false,
          message: `pi-workspaces: you already hold the writer lease for ${workspace.displayName}.`,
        };
      }
      const alive = isOwnerAlive({
        pid: lease.ownerPid,
        startMarker: lease.ownerStartMarker,
      });
      // A dead owner leaves nothing to fence; releasing its lease keeps the generations low.
      if (!alive) {
        try {
          releaseLease(workspaceId, lease.generation, { dbPath: registry.dbPath });
        } catch (error) {
          return { ok: false, message: message(error) };
        }
        return {
          ok: true,
          message:
            `pi-workspaces: released the dead lease of ${workspace.displayName} ` +
            `(session ${lease.ownerSessionId}, pid ${lease.ownerPid}); ` +
            "press Enter to open it.",
        };
      }
      try {
        takeLease(
          workspaceId,
          {
            sessionId: state.sessionId,
            pid: process.pid,
            startMarker: processStartMarker(process.pid),
          },
          lease.ownerSessionId,
          { dbPath: registry.dbPath },
        );
      } catch (error) {
        return {
          ok: false,
          message: `pi-workspaces: could not take over ${workspace.displayName}: ${message(error)}`,
        };
      }
      return {
        ok: true,
        message:
          `pi-workspaces: took over the writer lease of ${workspace.displayName} from ` +
          `session ${lease.ownerSessionId} (pid ${lease.ownerPid}). That session keeps its ` +
          "conversation but can no longer write there.",
      };
    },

    async restoreWorkspace(rawWorkspaceId) {
      const workspaceId = targetWorkspaceId(rawWorkspaceId);
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      try {
        const outcome = await restoreWorkspaceWithRuntime(state, workspaceId);
        return { ok: outcome.ok, message: outcome.message };
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    },

    async openOdd(oddPath, workspace) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null || repository === null) return missing ?? UNAVAILABLE;
      if (controls?.openOdd === undefined) {
        return {
          ok: false,
          message:
            "pi-workspaces: opening the ODD panel is unavailable in this host; nothing was changed.",
        };
      }
      const resolved = resolveOddTarget(oddPath, workspace?.path ?? null, repository.primaryPath);
      controls.openOdd(resolved);
      return { ok: true, message: `opening ODD ${oddPath} in /odd.` };
    },

    async inspectCandidate(_integrationId, childPath) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (childPath === null) {
        return {
          ok: false,
          message:
            "pi-workspaces: this candidate's worktree was already removed; nothing to inspect.",
        };
      }
      if (!existsSync(childPath)) {
        return {
          ok: false,
          message: `pi-workspaces: candidate worktree ${childPath} no longer exists; nothing to inspect.`,
        };
      }
      if (controls?.openFiles === undefined) {
        return {
          ok: false,
          message:
            "pi-workspaces: opening a candidate in /files is unavailable in this host; nothing was changed.",
        };
      }
      controls.openFiles(childPath);
      return { ok: true, message: `opening candidate worktree ${childPath} in /files.` };
    },

    async openWorkspaceFiles(workspace) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (
        workspace.repositoryId !== undefined &&
        repository !== null &&
        workspace.repositoryId !== repository.id
      ) {
        return {
          ok: false,
          message: `pi-workspaces: /files only reviews the current project; workspace ${workspace.displayName} belongs to another project.`,
        };
      }
      if (workspace.closed === true) {
        return {
          ok: false,
          message: `pi-workspaces: workspace ${workspace.displayName} is closed; its path was removed, so nothing can be reviewed in /files.`,
        };
      }
      if (!existsSync(workspace.path)) {
        return {
          ok: false,
          message: `pi-workspaces: worktree ${workspace.path} is no longer on disk; nothing can be reviewed in /files.`,
        };
      }
      if (controls?.openFiles === undefined) {
        return {
          ok: false,
          message:
            "pi-workspaces: opening a worktree in /files is unavailable in this host; nothing was changed.",
        };
      }
      controls.openFiles(workspace.path);
      return { ok: true, message: `opening worktree ${workspace.path} in /files.` };
    },

    async resumeSession(sessionId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      const session = registry.sessions.get(sessionId);
      if (session === null) {
        return { ok: false, message: `pi-workspaces: conversation ${sessionId} is unknown.` };
      }
      const associatedId = registry.associations.currentWorkspaceForSession(sessionId);
      const associated = associatedId === null ? null : registry.workspaces.get(associatedId);
      if (associated?.closed === true) {
        return {
          ok: false,
          message: `pi-workspaces: workspace ${associated.displayName} is closed; restore it from /workspace before resuming this conversation.`,
        };
      }
      if (associated !== null) {
        let lease: ReturnType<typeof getLease>;
        try {
          lease = getLease(associated.id, { dbPath: registry.dbPath });
        } catch (error) {
          return { ok: false, message: message(error) };
        }
        if (lease !== null && lease.ownerSessionId !== state.sessionId) {
          const alive = isOwnerAlive({
            pid: lease.ownerPid,
            startMarker: lease.ownerStartMarker,
          });
          if (alive) {
            return {
              ok: false,
              message: `pi-workspaces: another session is already working in workspace ${associated.displayName}; opening another conversation there is blocked to avoid collisions. Close that session first.`,
            };
          }
          try {
            releaseLease(associated.id, lease.generation, { dbPath: registry.dbPath });
          } catch {
            // A stale lease left behind never blocks opening a conversation.
          }
        }
        const boundHere =
          state.binding.kind === "managed" && state.binding.workspace.id === associated.id;
        if (!boundHere && foreignLiveSessionAt(associated.path, state.sessionId)) {
          return {
            ok: false,
            message: `pi-workspaces: another session is already working in workspace ${associated.displayName}; opening another conversation there is blocked to avoid collisions. Close that session first.`,
          };
        }
      }
      if (controls === undefined) return { ok: false, message: SESSION_SWITCH_UNAVAILABLE };
      if (controls.canSwitch?.() === false) return { ok: false, message: SWITCH_WHILE_BUSY };
      if (session.file === null) {
        return {
          ok: false,
          message:
            "pi-workspaces: Pi recorded no session file for that conversation, so it cannot be resumed from here; resume it from Pi's session list.",
        };
      }
      controls.resume(session.file, session.name ?? sessionId);
      return {
        ok: true,
        message: `switch planned: resuming conversation ${
          session.name ?? sessionId
        } in its own workspace once this panel closes.`,
      };
    },

    async renameSession() {
      return { ok: false, message: SESSION_RENAME_UNAVAILABLE };
    },

    /**
     * Delete one conversation the way Pi's own session list does: its file first, then its record,
     * so a failure to remove the file leaves the registry untouched and the row still listed. The
     * conversation this session is running in is never a candidate, and nothing else is touched:
     * no workspace, no branch, no lease, no other conversation.
     */
    async deleteSession(sessionId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      if (sessionId === state.sessionId) {
        return {
          ok: false,
          message: "pi-workspaces: that is the conversation you are in; it cannot be deleted here.",
        };
      }
      const session = registry.sessions.get(sessionId);
      if (session === null) {
        return { ok: false, message: `pi-workspaces: conversation ${sessionId} is unknown.` };
      }
      if (session.file !== null) {
        try {
          await rm(session.file, { force: true });
        } catch (error) {
          return { ok: false, message: message(error) };
        }
      }
      registry.sessions.removeMany([sessionId]);
      return {
        ok: true,
        message: `pi-workspaces: deleted conversation ${session.name ?? sessionId}; its file and its record are gone.`,
      };
    },

    async previewCleanup(scope, mode = "clean"): Promise<CleanupActionResult> {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null || repository === null) {
        return missing ?? UNAVAILABLE;
      }
      try {
        const engine = loadCleanupEngine();
        const request = {
          scope,
          mode,
          repoPath: repository.primaryPath,
          registry,
          config,
          currentWorkspaceId: currentWorkspaceId(),
          liveSessionPaths: liveSessionPaths(),
        };
        const preview = await engine.preview(request);
        return {
          ok: true,
          message: describePreview(preview),
          token: preview,
        };
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    },

    async executeCleanup(scope, token, mode = "clean") {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null || repository === null) {
        return missing ?? UNAVAILABLE;
      }
      try {
        const engine = loadCleanupEngine();
        const summary = await engine.execute(
          {
            scope,
            mode,
            repoPath: repository.primaryPath,
            registry,
            config,
            currentWorkspaceId: currentWorkspaceId(),
            liveSessionPaths: liveSessionPaths(),
          },
          token as CleanupPreview,
        );
        return {
          ok: summary.failed.length === 0,
          message: `cleanup removed ${summary.removedWorkspaces.length} worktree(s) and ${summary.removedSubagents.length} subagent worktree(s), skipped ${summary.skipped.length}, failed ${summary.failed.length}; sessions and branches are untouched.`,
        };
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    },

    async previewWorktreeRemoval(rawTarget): Promise<CleanupActionResult> {
      const target = targetWorkspaceId(rawTarget);
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null || repository === null) return missing ?? UNAVAILABLE;
      try {
        const engine = loadCleanupEngine();
        const request = {
          scope: "project" as const,
          // Force so the preview states the loss; the mode used is the one the plan turns out to need.
          mode: "force" as const,
          only: [target],
          repoPath: repository.primaryPath,
          registry,
          config,
          currentWorkspaceId: currentWorkspaceId(),
          liveSessionPaths: liveSessionPaths(),
        };
        const preview = await engine.preview(request);
        const plan = preview.groups.flatMap((group) => group.workspaces)[0];
        if (plan === undefined) {
          return {
            ok: false,
            message: "pi-workspaces: that worktree is already gone; nothing to remove.",
          };
        }
        if (!plan.removable) {
          return {
            ok: false,
            message: `pi-workspaces: cannot remove ${plan.displayName}: ${plan.reasons.join("; ")}.`,
          };
        }
        return {
          ok: true,
          message: describeWorktreeRemoval(plan),
          // Panel close is always a force close: it warns about every loss, then cascades.
          token: { preview, mode: "force" as const },
        };
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    },

    async deleteWorktree(rawTarget, token) {
      const target = targetWorkspaceId(rawTarget);
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null || repository === null) return missing ?? UNAVAILABLE;
      try {
        const engine = loadCleanupEngine();
        const { preview, mode } = token as { preview: CleanupPreview; mode: CleanupMode };
        const summary = await engine.execute(
          {
            scope: "project",
            mode,
            repoPath: repository.primaryPath,
            registry,
            config,
            currentWorkspaceId: currentWorkspaceId(),
            liveSessionPaths: liveSessionPaths(),
          },
          preview,
        );
        const failed = summary.failed[0];
        if (failed !== undefined) return { ok: false, message: message(failed.reason) };
        if (summary.removedWorkspaces.length === 0) {
          return {
            ok: false,
            message: "pi-workspaces: the worktree was not removed; nothing changed.",
          };
        }
        return {
          ok: true,
          message: `pi-workspaces: closed worktree ${target.replace(/^unmanaged:/, "")}; its branch, ODD record and conversations are kept.`,
        };
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    },

    async inspectIntegration(integrationId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      try {
        const inspection = await inspectRetained({
          registry,
          integrationId,
          stateDir: state.stateDir,
        });
        const files = inspection.files.changed;
        const listed = files.slice(0, 5).join(", ");
        const more = files.length > 5 ? ` (+${files.length - 5} more)` : "";
        return {
          ok: true,
          message: `retained ${inspection.status}: ${files.length} changed file${
            files.length === 1 ? "" : "s"
          } ${listed}${more} in ${
            inspection.workspacePath ?? "a child worktree that is already removed"
          }. Integrating applies them to the parent worktree and never commits; discarding drops them.`,
        };
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    },

    async integrateIntegration(integrationId) {
      return await decideIntegration(integrationId, "integrate");
    },

    async discardIntegration(integrationId) {
      return await decideIntegration(integrationId, "discard");
    },

    async reload(allProjects) {
      return await load(allProjects === true);
    },
  };
  return actions;
}
