/**
 * Pi extension entry point (T8): wires the Pi-independent core into Pi 1.10.
 *
 * Event usage, per `docs/extensions.md` of the installed package:
 * - `session_start` / `session_shutdown`: bind or release the workspace runtime and lease.
 * - `tool_call`: primary-checkout write guard (argument-free block) and delegation interception
 *   (`event.input` mutation is honoured by Pi; no schema is modified).
 * - `tool_result` / `message_end`: capture and retain a finished delegation's changes and report the
 *   outcome in the tool result (or in the replacement background message), never in the parent tree.
 * - `before_agent_start`: additive, idempotent orchestrator prompt injection.
 * - `registerCommand`: `/workspace` (also `alt+e`) and the read-only `/workspace-status`.
 * - `registerTool`: `workspace_reconcile`, the root parent's decision surface for a retained
 *   worker result (inspect / integrate / discard; it never commits).
 *
 * Every hook is a no-op when the extension is disabled or the runtime could not be built, and no
 * path falls back silently to writing in the primary checkout.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createGentleShellAdapter } from "../lib/adapter/index.ts";
import {
  type AdoptionHostPort,
  adoptionScanDue,
  scanForAdoptedWorktrees,
} from "../lib/adoption.ts";
import type { PiContext, PiHost, PiNotice, PiToolInfo } from "../lib/api.ts";
import { bootstrapSession } from "../lib/bootstrap.ts";
import { registerWorkspaceCommands } from "../lib/commands.ts";
import type { WorkspaceConfig } from "../lib/config.ts";
import { resolveConfig } from "../lib/config-host.ts";
import {
  correlateCompletion,
  delegationToolDescriptors,
  interceptDelegation,
} from "../lib/delegation.ts";
import { checkedOutBranch, principalBranchName } from "../lib/git/default-branch.ts";
import { evaluateWriteGuard } from "../lib/guard.ts";
import { homeLease, releaseAllLeases, renewAllLeases } from "../lib/lease-set.ts";
import { type OddWriteHostPort, routeOddWrite } from "../lib/odd-route.ts";
import { orchestratorInjection } from "../lib/prompt-host.ts";
import { checkRequirements, type RequirementsResult } from "../lib/requirements.ts";
import { createMoveSlot, dispatchPendingMove } from "../lib/routing.ts";
import type { RuntimeState } from "../lib/runtime.ts";
import { gatePendingMoveToolCall } from "../lib/session/move.ts";
import { reconcileToolDefinition } from "../lib/tool-reconcile.ts";

export interface ExtensionOptions {
  /** Durable state directory; defaults to the registry state dir (`PI_WORKSPACES_STATE_DIR`). */
  stateDir?: string;
}

export interface InstalledExtension {
  /** Current runtime object, or null while disabled or before `session_start`. */
  state(): RuntimeState | null;
  /** Release the lease and close the registry, as `session_shutdown` does. */
  close(): Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Install the extension on a Pi host (the real `ExtensionAPI` or a fake in tests). */
export function install(host: PiHost, options: ExtensionOptions = {}): InstalledExtension {
  let state: RuntimeState | null = null;
  const moveSlot = createMoveSlot();

  function emit(ctx: PiContext, notices: readonly PiNotice[]): void {
    for (const notice of notices) ctx.ui.notify(notice.message, notice.kind);
  }

  function notifyOnce(ctx: PiContext, key: string, notice: PiNotice): void {
    if (state === null || state.notified.has(key)) return;
    state.notified.add(key);
    ctx.ui.notify(notice.message, notice.kind);
  }

  /** Tool inventory, read tolerantly: a throwing host inventory is an empty one, never a crash. */
  function safeTools(): readonly PiToolInfo[] {
    try {
      const tools = host.getAllTools();
      return Array.isArray(tools) ? tools : [];
    } catch {
      return [];
    }
  }

  /** Whether the recorded verdict (I9) puts this session in degraded mode. */
  function degraded(): boolean {
    return state?.requirements?.degraded === true;
  }

  /**
   * Re-probe Gentle Shell (I9): the adapter's tool inventory can change between turns as
   * extensions load or unload, so the verdict is refreshed here and at session_start.
   * A missing Gentle Shell warns exactly once per session through the notice port.
   */
  function warnGentleShellMissing(ctx: PiContext, result: RequirementsResult): void {
    const missing = result.missing.length === 0 ? "" : ` Missing: ${result.missing.join(", ")}.`;
    notifyOnce(ctx, "gentle-shell-missing", {
      kind: "warning",
      message:
        "pi-workspaces: Gentle Shell was not detected; worktree registration and the agent-status panel are unavailable, so this session is read-only for writes in the primary checkout. Install Gentle Shell or run Pi through the Gentle Shell launcher." +
        missing,
    });
  }

  function refreshRequirements(ctx: PiContext): RequirementsResult | null {
    if (state === null) return null;
    const result = checkRequirements({ host, config: state.config });
    state.requirements = result;
    state.adapter.discover(delegationToolDescriptors(safeTools()));
    if (result.degraded) warnGentleShellMissing(ctx, result);
    return result;
  }

  /** Renew every held writer lease; a lost lease drops only its entry and disables writes behind it. */
  function renewLease(ctx: PiContext): void {
    if (state === null || state.registry === null || state.leases.size === 0) return;
    const result = renewAllLeases(state);
    for (const lost of result.lost) {
      notifyOnce(ctx, `lease-lost:${lost.lease.workspaceId}`, {
        kind: "error",
        message: `pi-workspaces: the writer lease was lost or fenced (${lost.reason}). Write-capable tools are blocked; run /workspace-status before continuing.`,
      });
    }
  }

  function closeState(): void {
    if (state === null) return;
    // releaseAllLeases reports failures instead of throwing: a fenced or already released
    // lease must not throw during shutdown.
    releaseAllLeases(state);
    state.registry?.close();
    state = null;
  }

  host.on("session_start", async (_event, ctx) => {
    closeState();
    const config = resolveConfig(host.getSettings());
    if (!config.enabled) return;

    const adapter = createGentleShellAdapter();
    adapter.discover(delegationToolDescriptors(safeTools()));
    try {
      const boot = await bootstrapSession({
        ctx,
        config,
        adapter,
        settings: host.getSettings(),
        host,
        ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      });
      state = boot.state;
      emit(ctx, boot.notices);
      // Bootstrap already probed (I9) and recorded the verdict on state; warn once here,
      // through the same once-per-session notice port as the before_agent_start re-probe.
      if (state.requirements?.degraded === true) {
        warnGentleShellMissing(ctx, state.requirements);
      }
    } catch (error) {
      closeState();
      ctx.ui.notify(
        `pi-workspaces: session startup failed: ${errorMessage(error)}. Workspace hooks are inactive for this session; nothing was created in the primary checkout.`,
        "error",
      );
    }
  });

  host.on("session_shutdown", async () => {
    closeState();
  });

  // The extension port does not declare `agent_settled`; the real host fires it when a turn
  // fully settles, which is the documented point to dispatch the move command (I4).
  const onSettled = host.on as unknown as (
    event: string,
    handler: (event: unknown, ctx: PiContext) => unknown,
  ) => void;
  onSettled("agent_settled", async (_event, ctx) => {
    if (state === null) return;
    // Adoption by effect (I6) runs first, behind the cheap gate, and never touches a pending
    // move: when both happen in one turn the move still wins and adoption only registers.
    const scanDue = !degraded() && adoptionScanDue(state);
    state.bashTouched = false;
    state.toolTouched = false;
    if (scanDue) {
      try {
        await scanForAdoptedWorktrees({ state, host: adoptionHost(host, ctx), cwd: ctx.cwd });
      } catch {
        // The scan swallows its own failures; a host failure here changes nothing either.
      }
    }
    if (!degraded()) {
      dispatchPendingMove({
        state,
        slot: moveSlot,
        send: (command) => host.sendUserMessage(command, { expandPromptTemplates: true }),
      });
    }
  });

  host.on("before_agent_start", (event, ctx) => {
    if (state === null) return undefined;
    // A degraded session still gets a prompt section (the shortened one saying writes
    // are unavailable); prompt-host owns that choice, so only lease renewal is skipped.
    const degradedNow = refreshRequirements(ctx)?.degraded === true;
    if (!degradedNow) renewLease(ctx);
    const injected = orchestratorInjection({
      enabled: true,
      degraded: degradedNow,
      config: state.config,
      adapter: state.adapter,
      binding: state.binding,
      hasLease: homeLease(state) !== null,
      systemPrompt: event.systemPrompt,
    });
    return injected === null ? undefined : { systemPrompt: injected };
  });

  /** The branch checked out in the primary checkout and the branch this repository treats as principal. */
  async function primaryBranchFacts(
    primaryPath: string,
    config: WorkspaceConfig,
  ): Promise<{ primaryBranch: string | null; principalBranch: string | null }> {
    const [primaryBranch, principalBranch] = await Promise.all([
      checkedOutBranch(primaryPath),
      principalBranchName(primaryPath, config),
    ]);
    return { primaryBranch, principalBranch };
  }

  host.on("tool_call", async (event, ctx) => {
    if (state === null) return undefined;
    // Cheap adoption gate (I6): any tool activity counts for a primary session, and a bash
    // call counts anywhere, because either could have run `git worktree add` this turn.
    state.toolTouched = true;
    if (event.toolName === "bash") state.bashTouched = true;
    renewLease(ctx);
    // While a move is pending every call except the originating one is blocked with
    // `terminate: true` (I4), so nothing else runs in the old workspace before the move.
    if (state.pendingMove !== null) {
      const targetPath =
        state.registry?.workspaces.get(state.pendingMove.workspaceId)?.path ??
        state.pendingMove.workspaceId;
      const gate = gatePendingMoveToolCall({
        pendingMove: state.pendingMove,
        toolCallId: event.toolCallId,
        targetPath,
      });
      if (gate !== null) return gate;
    }
    // The ODD route runs next: a handled call redirects the write before the tool runs and
    // skips the guard for that call (I3); the resulting move switches at `agent_settled` (I4).
    const routed = degraded()
      ? undefined
      : await routeOddWrite({
          state,
          toolName: event.toolName,
          toolInput: event.input,
          toolCallId: event.toolCallId,
          cwd: ctx.cwd,
          host: oddWriteHost(host),
        });
    if (routed !== undefined) {
      return routed.block ? { block: true, reason: routed.reason } : undefined;
    }
    // Only a primary session needs the branch facts, and only then is Git read: one probe per
    // write, never cached, so a branch switched mid-session is seen at once.
    const branchFacts =
      state.binding.kind === "primary" && state.repository !== null
        ? await primaryBranchFacts(state.repository.primaryPath, state.config)
        : null;
    const guard = evaluateWriteGuard({
      enabled: true,
      toolName: event.toolName,
      binding: state.binding,
      hasLease: homeLease(state) !== null,
      primaryBranch: branchFacts?.primaryBranch ?? null,
      principalBranch: branchFacts?.principalBranch ?? null,
    });
    if (guard !== null) return guard;
    const blocked = await interceptDelegation({
      state,
      toolName: event.toolName,
      toolInput: event.input,
      report: (notice) => {
        notifyOnce(ctx, `delegation:${notice.message}`, notice);
      },
    });
    return blocked ?? undefined;
  });

  host.on("tool_result", async (event) => {
    if (state === null) return undefined;
    const report = await correlateCompletion({
      state,
      toolName: event.toolName,
      eventKey: `tool:${event.toolCallId}`,
      result: { details: event.details, content: event.content, isError: event.isError },
    });
    const note = state.toolNotes.get(event.toolCallId);
    if (note !== undefined) state.toolNotes.delete(event.toolCallId);
    if (report === null && note === undefined) return undefined;
    const appended = [report?.block, note].filter(
      (part): part is string => typeof part === "string" && part !== "",
    );
    // The patched content is what the parent model reads and what the transcript keeps.
    return { content: toolResultContent(event.content, appended.join("\n\n")) };
  });

  host.on("message_end", async (event) => {
    if (state === null) return undefined;
    // Gentle Shell reports background completions as a custom message. Pi replaces the finalized
    // message in place, so the retained-result block reaches both the transcript and the model.
    if (event.message.customType !== "gentle-agents.result") return undefined;
    const report = await correlateCompletion({
      state,
      toolName: "subagent_run",
      ...(event.message.timestamp === undefined
        ? {}
        : { eventKey: `message:${event.message.timestamp}` }),
      result: { details: event.message.details, content: event.message.content, isError: false },
    });
    if (report === null) return undefined;
    return {
      message: { ...event.message, content: messageContent(event.message.content, report.block) },
    };
  });

  registerWorkspaceCommands(host, { state: () => state, moveSlot });
  host.registerTool(reconcileToolDefinition({ state: () => state }));

  return {
    state: () => state,
    close: async () => {
      closeState();
    },
  };
}

/**
 * Host port for the ODD route's Gentle Shell registration: `appendEntry` is a Pi API
 * method, while the change event goes on the Pi event bus (`pi.events.emit` on the real
 * host, `emit` on the fake). Both stay optional so a host without them simply skips
 * registration.
 */
function oddWriteHost(host: PiHost): OddWriteHostPort {
  const bus = host as unknown as {
    events?: { emit?: (name: string, data: unknown) => void };
  };
  return {
    appendEntry: (type, data) => host.appendEntry?.(type, data),
    emit: (name, data) => {
      if (host.emit !== undefined) {
        host.emit(name, data);
        return;
      }
      bus.events?.emit?.(name, data);
    },
  };
}

/** Host port for adoption (I6): Gentle Shell registration plus the UI notice port. */
function adoptionHost(host: PiHost, ctx: PiContext): AdoptionHostPort {
  return {
    ...oddWriteHost(host),
    notify: (notice) => ctx.ui.notify(notice.message, notice.kind),
  };
}

/**
 * Append the completion block as one more content item, never replacing what the tool produced.
 */
function toolResultContent(content: unknown, block: string): readonly unknown[] {
  const items = Array.isArray(content) ? [...content] : [];
  return [...items, { type: "text", text: block }];
}

/**
 * Append the completion block to a custom message: the text of a string message is kept first, and
 * a content array gains one more item. Nothing the producer wrote is dropped.
 */
function messageContent(content: unknown, block: string): string | readonly unknown[] {
  if (typeof content === "string") {
    return content.trim() === "" ? block : `${content.trim()}\n\n${block}`;
  }
  return toolResultContent(content, block);
}

/**
 * Pi calls the default export with its `ExtensionAPI`. The port above is a structural subset of
 * it (same event names, handler shapes and command signature); the cast keeps one boundary here
 * instead of leaking Pi's full type surface into the core wiring.
 */
export default function piWorkspaces(pi: ExtensionAPI): void {
  install(pi as unknown as PiHost);
}
