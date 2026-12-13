/**
 * The user-facing commands wired into Pi (PRD 4.6, S6).
 *
 * `/workspace` (also `alt+e`) opens the manager seam: every workspace and conversation action is a
 * key in that panel. `/workspace-status` prints the read-only diagnostics report; it is the
 * only sibling command and never changes state.
 */

import type { PiCommandContext, PiCommandDefinition, PiHost } from "./api.ts";
import { createWorkspaceManager, diagnosticsLines, workspaceListLines } from "./manager.ts";
import {
  createMoveSlot,
  type MoveSlot,
  moveNonce,
  performPendingMove,
  resumeConversation,
  startConversationInWorkspace,
} from "./routing.ts";
import type { RuntimeState } from "./runtime.ts";

export interface CommandDeps {
  state(): RuntimeState | null;
  /** Single-flight slot of a dispatched pending move, shared with the `agent_settled` handler. */
  moveSlot?: MoveSlot;
}

const DISABLED_MESSAGE =
  "pi-workspaces: workspace isolation is disabled by configuration (piWorkspaces.enabled=false); nothing was created or changed.";

/**
 * Show a notice, discarding the failure of a stale context: Pi invalidates the last error after a
 * replacement, so the failure of a switch that already tore the session down has no UI to reach.
 */
function notifySafely(ctx: PiCommandContext, message: string, kind: "info" | "error"): void {
  try {
    ctx.ui.notify(message, kind);
  } catch {
    // A stale context cannot show UI; the outcome is already recorded in the registry.
  }
}

async function runWorkspace(args: string, ctx: PiCommandContext, deps: CommandDeps): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  // `/workspace __move <nonce>` is the internal pending-move command dispatched at
  // `agent_settled`; the nonce must match the dispatched move.
  const pendingNonce = moveNonce(args);
  if (pendingNonce !== null && deps.moveSlot?.nonce === pendingNonce) {
    await performPendingMove({
      state,
      ctx,
      slot: deps.moveSlot,
      nonce: pendingNonce,
      getState: deps.state,
    });
    return;
  }
  const outcome = await createWorkspaceManager({ state, ctx }).open();
  if (outcome.kind === "switch") {
    const request = outcome.request;
    const result =
      request.kind === "resume"
        ? await resumeConversation({
            ctx,
            sessionFile: request.sessionFile,
            label: request.label,
          })
        : await startConversationInWorkspace({
            state,
            ctx,
            workspaceId: request.workspaceId,
          });
    // After a successful switch this ctx is stale and must not be used again; the replacement
    // session is its own feedback. A failure left the session untouched, or was thrown after Pi
    // tore it down, so the report must never throw on a context that no longer exists.
    if (!result.ok) notifySafely(ctx, result.message, "error");
    return;
  }
  if (outcome.kind !== "unavailable") return;
  for (const line of workspaceListLines(state)) ctx.ui.notify(line, "info");
  ctx.ui.notify(`pi-workspaces: ${outcome.reason}`, "info");
}

async function runStatus(_args: string, ctx: PiCommandContext, deps: CommandDeps): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  ctx.ui.notify(diagnosticsLines(state).join("\n"), "info");
}

const COMMANDS: Readonly<
  Record<
    string,
    {
      description: string;
      handler: (args: string, ctx: PiCommandContext, deps: CommandDeps) => Promise<void>;
    }
  >
> = {
  workspace: { description: "List and manage isolated workspaces", handler: runWorkspace },
  "workspace-status": {
    description: "Show the pi-workspaces diagnostics report",
    handler: runStatus,
  },
};

/** Register the workspace command on a Pi host. */
export function registerWorkspaceCommands(host: PiHost, deps: CommandDeps): void {
  const resolved: CommandDeps = {
    state: deps.state,
    moveSlot: deps.moveSlot ?? createMoveSlot(),
  };
  for (const [name, definition] of Object.entries(COMMANDS)) {
    const command: PiCommandDefinition = {
      description: definition.description,
      handler: (args, ctx) => definition.handler(args, ctx, resolved),
    };
    host.registerCommand(name, command);
  }
  // The shortcut handler has no `switchSession`, so it runs the command, which does.
  host.registerShortcut?.("alt+e", {
    description: "Open the pi-workspaces manager",
    handler: (ctx) => {
      if (ctx.isIdle?.() === false) {
        ctx.ui.notify(
          "pi-workspaces: wait for the current turn to finish before opening /workspace.",
          "info",
        );
        return;
      }
      host.sendUserMessage("/workspace", { expandPromptTemplates: true });
    },
  });
}
