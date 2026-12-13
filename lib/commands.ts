/**
 * The user-facing commands wired into Pi (PRD 4.6, S6).
 *
 * `/workspace` (also `alt+e`) opens the manager seam: every workspace and conversation action is a
 * key in that panel, and the internal `/workspace __route <nonce>` argument is the first-prompt
 * route a held prompt uses. `/workspace-status` prints the read-only diagnostics report; it is the
 * only sibling command and never changes state.
 */

import type { PiCommandContext, PiCommandDefinition, PiHost } from "./api.ts";
import { createWorkspaceManager, diagnosticsLines, workspaceListLines } from "./manager.ts";
import {
  createMoveSlot,
  createPromptSlot,
  type MoveSlot,
  moveNonce,
  type PromptSlot,
  performPendingMove,
  resumeConversation,
  routeFirstPrompt,
  routeNonce,
  startConversationInWorkspace,
} from "./routing.ts";
import type { RuntimeState } from "./runtime.ts";

export interface CommandDeps {
  state(): RuntimeState | null;
  /** Single-flight slot of held first prompts, shared with the `input` handler. */
  slot: PromptSlot;
  /** Single-flight slot of a dispatched pending move, shared with the `agent_settled` handler. */
  moveSlot?: MoveSlot;
}

const DISABLED_MESSAGE =
  "pi-workspaces: workspace isolation is disabled by configuration (piWorkspaces.enabled=false); nothing was created or changed.";

async function runWorkspace(args: string, ctx: PiCommandContext, deps: CommandDeps): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  // `/workspace __route <nonce>` is the internal route of a held first prompt; the nonce must match
  // the held slot. Anything else (including a stale nonce) opens the panel as usual.
  const nonce = routeNonce(args);
  if (nonce !== null && deps.slot.held?.nonce === nonce) {
    await routeFirstPrompt({ state, ctx, slot: deps.slot, nonce });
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
    // session is its own feedback. A failure left the session untouched, so it is safe to report.
    if (!result.ok) ctx.ui.notify(result.message, "error");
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
    slot: deps.slot ?? createPromptSlot(),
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
