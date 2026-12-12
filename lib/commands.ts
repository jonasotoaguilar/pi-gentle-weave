/**
 * The one user-facing command wired into Pi (PRD 4.6, S6).
 *
 * `/workspace` opens the manager seam: every workspace and conversation action is a key in that
 * panel, and the internal `/workspace __route <nonce>` argument is the first-prompt route a held
 * prompt uses. There are no sibling commands: creating, restoring, cleaning up and reading
 * diagnostics all happen inside the panel, so there is one entry point to learn and one place where
 * state changes.
 */

import type { PiCommandContext, PiCommandDefinition, PiHost } from "./api.ts";
import { createWorkspaceManager, workspaceListLines } from "./manager.ts";
import {
  createPromptSlot,
  type PromptSlot,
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
};

/** Register the workspace command on a Pi host. */
export function registerWorkspaceCommands(host: PiHost, deps: CommandDeps): void {
  const resolved: CommandDeps = { state: deps.state, slot: deps.slot ?? createPromptSlot() };
  for (const [name, definition] of Object.entries(COMMANDS)) {
    const command: PiCommandDefinition = {
      description: definition.description,
      handler: (args, ctx) => definition.handler(args, ctx, resolved),
    };
    host.registerCommand(name, command);
  }
}
