/**
 * Action wiring of the `/workspace` manager (PRD 4.6) to the lifecycle, session and cleanup cores.
 *
 * Every method returns a result value: a failure is reported by the manager and never thrown into
 * the TUI. Session resumption and conversation naming depend on Pi APIs this integration surface
 * does not expose, so they degrade to a readable message instead of pretending to work.
 */

import type { CleanupPreview } from "../cleanup/index.ts";
import { describePreview, loadCleanupEngine } from "../cleanup-host.ts";
import {
  archiveWorkspace,
  createRootWorkspace,
  externalWorktrees,
  renameWorkspace,
  resumeWorkspace,
  suspendWorkspace,
} from "../lifecycle/index.ts";
import { diagnosticsLines } from "../manager.ts";
import { discardRetained, inspectRetained, integrateRetained } from "../reconcile/index.ts";
import { restoreWorkspace as restoreArchived } from "../restore.ts";
import type { RuntimeState } from "../runtime.ts";
import { moveConversation } from "../session/index.ts";
import { errorMessage } from "./errors.ts";
import { loadManagerData } from "./loader.ts";
import type { ActionResult, CleanupActionResult, CleanupScope, ManagerActions } from "./types.ts";

export const SESSION_SWITCH_UNAVAILABLE =
  "resuming a conversation needs Pi's native session switch, which this build does not provide; start Pi in the workspace directory and use /resume, or open /workspace again there.";

export const SESSION_RENAME_UNAVAILABLE =
  "renaming a conversation needs Pi's native session rename API, which this integration surface does not expose; rename it from Pi's session list.";

function message(error: unknown): string {
  return `pi-workspaces: ${errorMessage(error)}`;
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
}

export function createManagerActions(
  state: RuntimeState,
  controls?: ManagerControls,
): ManagerActions {
  const registry = state.registry;
  const repository = state.repository;
  const config = state.config;
  const currentWorkspaceId = state.binding.kind === "managed" ? state.binding.workspace.id : null;

  async function load() {
    const external = async () => {
      if (state.reconcile !== null) return state.reconcile.external;
      if (repository === null || registry === null) return [];
      return await externalWorktrees({ repoPath: repository.primaryPath, registry });
    };
    return await loadManagerData({
      registry,
      repositoryId: repository?.id ?? null,
      sessionId: state.sessionId,
      currentWorkspaceId,
      now: () => Date.now(),
      externalWorktrees: external,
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

  return {
    async createWorkspace(input) {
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
        return {
          ok: true,
          message: `created workspace ${created.displayName} at ${created.path} (branch ${
            created.branch ?? "detached"
          }). This Pi process keeps its current directory; start Pi in the new workspace to work there.`,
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
        return { ok: false, message: message(error) };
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
        return { ok: false, message: message(error) };
      }
    },

    async restoreWorkspace(workspaceId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      const outcome = await restoreArchived(state, workspaceId);
      return { ok: outcome.ok, message: outcome.message };
    },

    async moveConversation(workspaceId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      const fromWorkspaceId =
        state.binding.kind === "managed"
          ? state.binding.workspace.id
          : registry.associations.currentWorkspaceForSession(state.sessionId);
      if (fromWorkspaceId === null) {
        return {
          ok: false,
          message:
            "pi-workspaces: this conversation is not associated with a managed workspace, so there is nothing to move.",
        };
      }
      try {
        const result = await moveConversation({
          registry,
          sessionId: state.sessionId,
          fromWorkspaceId,
          toWorkspaceId: workspaceId,
        });
        if (!result.moved) return { ok: false, message: `pi-workspaces: ${result.reason}` };
        return {
          ok: true,
          message: `${result.contextEvent?.message ?? result.reason} This Pi process keeps its current directory; resume the conversation in the target workspace to continue there.`,
        };
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    },

    async resumeSession(sessionId) {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null) return missing ?? UNAVAILABLE;
      if (controls === undefined) return { ok: false, message: SESSION_SWITCH_UNAVAILABLE };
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

    async previewCleanup(scope): Promise<CleanupActionResult> {
      const missing = unavailable();
      if (missing !== null) return missing;
      if (registry === null || repository === null) {
        return missing ?? UNAVAILABLE;
      }
      try {
        const engine = loadCleanupEngine();
        const request = {
          scope,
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

    async executeCleanup(scope, token) {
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
            repoPath: repository.primaryPath,
            registry,
            config,
            currentWorkspaceId,
          },
          token as CleanupPreview,
        );
        return {
          ok: summary.failed.length === 0,
          message: `cleanup removed=${summary.removed.length} subagent-worktrees=${summary.removedSubagents.length} archived=${summary.archived.length} skipped=${summary.skipped.length} failed=${summary.failed.length} preserved-sessions=${summary.preservedSessions} sessions-deleted=${summary.sessionDeletions}.`,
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

    async diagnostics() {
      return { ok: true, message: diagnosticsLines(state).join("\n") };
    },

    async reload() {
      return await load();
    },
  };
}
