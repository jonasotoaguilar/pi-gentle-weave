/**
 * Action wiring of the `/workspace` manager (PRD 4.6) to the lifecycle, session and cleanup cores.
 *
 * Every method returns a result value: a failure is reported by the manager and never thrown into
 * the TUI. Session resumption and conversation naming depend on Pi APIs this integration surface
 * does not expose, so they degrade to a readable message instead of pretending to work.
 */

import { rm } from "node:fs/promises";
import type { CleanupPreview } from "../cleanup/index.ts";
import { describePreview, loadCleanupEngine } from "../cleanup-host.ts";
import {
  archiveWorkspace,
  createRootWorkspace,
  renameWorkspace,
  resumeWorkspace,
  suspendWorkspace,
  WorkspaceBlockedError,
} from "../lifecycle/index.ts";
import { discardRetained, inspectRetained, integrateRetained } from "../reconcile/index.ts";
import {
  getLease,
  isOwnerAlive,
  processStartMarker,
  releaseLease,
  takeLease,
} from "../registry/index.ts";
import { restoreWorkspace as restoreArchived } from "../restore.ts";
import type { RuntimeState } from "../runtime.ts";
import { errorMessage } from "./errors.ts";

function subjectOf(
  registry: { workspaces: { get(id: string): { displayName: string } | null } } | null,
  workspaceId: string,
): string {
  return registry?.workspaces.get(workspaceId)?.displayName ?? "that workspace";
}

import { loadManagerData } from "./loader.ts";
import type { ActionResult, CleanupActionResult, CleanupScope, ManagerActions } from "./types.ts";

export const SESSION_SWITCH_UNAVAILABLE =
  "resuming a conversation needs Pi's native session switch, which this build does not provide; start Pi in the workspace directory and use /resume, or open /workspace again there.";

export const SESSION_RENAME_UNAVAILABLE =
  "renaming a conversation needs Pi's native session rename API, which this integration surface does not expose; rename it from Pi's session list.";

function message(error: unknown): string {
  return `pi-workspaces: ${errorMessage(error)}`;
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

function blockedMessage(error: unknown, subject: string, verb: string): string | null {
  if (!(error instanceof WorkspaceBlockedError)) return null;
  const reasons = error.blockers.map((blocker) => BLOCKER_WORDS[blocker.code] ?? blocker.detail);
  return `pi-workspaces: cannot ${verb} ${subject}: ${reasons.join("; ")}.`;
}

function scopeLabel(scope: CleanupScope): string {
  return scope === "project" ? "the current project" : "all registered projects";
}

const UNAVAILABLE: ActionResult = {
  ok: false,
  message: "pi-workspaces: workspace state is unavailable for this session.",
};

/**
 * What the panel asks the command to do once its overlay is closed. Session replacement tears down
 * the runtime the overlay is drawn on, so the panel never switches by itself: it records the target
 * and the `/workspace` handler performs the switch with the context that owns `switchSession`.
 */
export interface ManagerControls {
  resume(sessionFile: string, label: string): void;
  startConversation(workspaceId: string, displayName: string): void;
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
  const currentWorkspaceId = state.binding.kind === "managed" ? state.binding.workspace.id : null;

  async function load() {
    return await loadManagerData({
      registry,
      repositoryId: repository?.id ?? null,
      sessionId: state.sessionId,
      currentWorkspaceId,
      now: () => Date.now(),
    });
  }

  /** The panel decides a retained result from the workspace that owns it, never from a child. */
  function integrationGuard(): ActionResult | null {
    if (state.binding.kind === "managed" && state.binding.workspace.kind === "root") return null;
    return {
      ok: false,
      message:
        "pi-workspaces: integrating or discarding a retained result is the root workspace's decision, and this session is not bound to a managed root workspace.",
    };
  }

  async function decideIntegration(
    integrationId: string,
    action: "integrate" | "discard",
  ): Promise<ActionResult> {
    const missing = unavailable() ?? integrationGuard();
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
    async createWorkspace(input) {
      if (input.name == null || input.name.trim() === "") {
        return {
          ok: false,
          message:
            "pi-workspaces: a new workspace needs a name; type one, or write an ODD under odd/tasks/ to create its workspace.",
        };
      }
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null || repository === null) return missing ?? UNAVAILABLE;
      try {
        const created = await createRootWorkspace({
          registry,
          config,
          lockDir: state.stateDir,
          repoPath: repository.primaryPath,
          name: input.name,
          base: input.base,
          provenance: "manual",
        });
        if (controls !== undefined) {
          if (controls.canSwitch?.() === false) {
            // The workspace exists now; saying so matters more than the switch that must wait.
            return {
              ok: true,
              message: `created workspace ${created.displayName} at ${created.path}; it will open once the running turn finishes.`,
            };
          }
          controls.startConversation(created.id, created.displayName);
          return {
            ok: true,
            message: `created workspace ${created.displayName} (branch ${
              created.branch ?? "detached"
            }); switching into it once this panel closes.`,
          };
        }
        return {
          ok: true,
          message: `created workspace ${created.displayName} at ${created.path} (branch ${
            created.branch ?? "detached"
          }).`,
        };
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    },

    async suspendOrResume(workspaceId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      try {
        const workspace = registry.workspaces.get(workspaceId);
        if (workspace === null) {
          return { ok: false, message: `pi-workspaces: workspace ${workspaceId} is unknown.` };
        }
        if (workspace.lifecycle === "suspended") {
          const resumed = await resumeWorkspace({
            registry,
            config,
            lockDir: state.stateDir,
            workspaceId,
          });
          return {
            ok: true,
            message: `activated workspace ${resumed.displayName} (${resumed.lifecycle}); files, sessions and identity are preserved.`,
          };
        }
        const suspended = await suspendWorkspace({
          registry,
          config,
          lockDir: state.stateDir,
          workspaceId,
        });
        return {
          ok: true,
          message: `suspended workspace ${suspended.displayName}; files, sessions, branch and identity are preserved.`,
        };
      } catch (error) {
        return {
          ok: false,
          message:
            blockedMessage(error, subjectOf(registry, workspaceId), "suspend or activate") ??
            message(error),
        };
      }
    },

    async rename(workspaceId, displayName) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      try {
        const renamed = await renameWorkspace({
          registry,
          config,
          lockDir: state.stateDir,
          workspaceId,
          displayName,
        });
        return {
          ok: true,
          message: `renamed workspace to ${renamed.displayName}; the directory path stays unchanged until relocation is applied at a safe boundary.`,
        };
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    },

    async archive(workspaceId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      try {
        const archived = await archiveWorkspace({
          registry,
          config,
          lockDir: state.stateDir,
          workspaceId,
          reason: "archived from /workspace",
        });
        return {
          ok: true,
          message: `archived workspace ${archived.displayName}; sessions, branch, files and ODD progress are preserved and it stays listed for recovery.`,
        };
      } catch (error) {
        return {
          ok: false,
          message:
            blockedMessage(error, subjectOf(registry, workspaceId), "archive") ?? message(error),
        };
      }
    },

    async restoreWorkspace(workspaceId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      const outcome = await restoreArchived(state, workspaceId);
      return { ok: outcome.ok, message: outcome.message };
    },

    /**
     * Takeover: the panel offers it only for a row another session holds and that session's
     * agent-status reports `idle`, and it never deletes a lease behind a live process. The
     * takeover writes a new, higher fencing generation for this session (`takeLease`), so the
     * displaced session keeps running but loses the right to write and is told so on its next
     * renewal. A holder whose liveness cannot be verified is replaced the same way, since the
     * generation, not the pid, is what fences a write.
     */
    async takeoverLease(workspaceId) {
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

    async resumeSession(sessionId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      if (controls === undefined) return { ok: false, message: SESSION_SWITCH_UNAVAILABLE };
      if (controls.canSwitch?.() === false) return { ok: false, message: SWITCH_WHILE_BUSY };
      const session = registry.sessions.get(sessionId);
      if (session === null) {
        return { ok: false, message: `pi-workspaces: conversation ${sessionId} is unknown.` };
      }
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

    async newConversation(workspaceId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      if (controls === undefined) return { ok: false, message: SESSION_SWITCH_UNAVAILABLE };
      if (controls.canSwitch?.() === false) return { ok: false, message: SWITCH_WHILE_BUSY };
      const workspace = registry.workspaces.get(workspaceId);
      if (workspace === null) {
        return { ok: false, message: `pi-workspaces: workspace ${workspaceId} is unknown.` };
      }
      controls.startConversation(workspaceId, workspace.displayName);
      return {
        ok: true,
        message: `switch planned: starting a new conversation in ${workspace.displayName} once this panel closes. The current conversation is preserved.`,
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
          currentWorkspaceId,
        };
        const preview = await engine.preview(request);
        return {
          ok: true,
          message: `${describePreview(preview)} (scope: ${scopeLabel(scope)})`,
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
            currentWorkspaceId,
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

    async reload() {
      return await load();
    },
  };
  return actions;
}
