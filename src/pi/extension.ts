/**
 * Pi extension entry point (T8): wires the Pi-independent core into Pi 1.10.
 *
 * Event usage, per `docs/extensions.md` of the installed package:
 * - `input`: hold the first prompt of a session that is unbound in the primary checkout and route
 *   it to a new workspace through the internal `/workspace __route <nonce>` command (PRD 4.1);
 *   every other input continues untouched.
 * - `session_start` / `session_shutdown`: bind or release the workspace runtime and lease.
 * - `tool_call`: primary-checkout write guard (argument-free block) and delegation interception
 *   (`event.input` mutation is honoured by Pi; no schema is modified).
 * - `tool_result` / `message_end`: delegation completion correlation and integration reporting.
 * - `before_agent_start`: additive, idempotent orchestrator prompt injection.
 * - `registerCommand`: `/workspace`, `/workspace-new`, `/workspace-restore`, `/workspace-status`,
 *   `/workspace-cleanup`.
 *
 * Every hook is a no-op when the extension is disabled or the runtime could not be built, and no
 * path falls back silently to writing in the primary checkout.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createGentleShellAdapter } from "../core/adapter/index.ts";
import { heartbeatLease, releaseLease } from "../core/registry/index.ts";
import type { PiContext, PiHost, PiNotice } from "./api.ts";
import { bootstrapSession } from "./bootstrap.ts";
import { registerWorkspaceCommands } from "./commands.ts";
import { resolveConfig } from "./config.ts";
import {
  correlateCompletion,
  delegationToolDescriptors,
  interceptDelegation,
} from "./delegation.ts";
import { evaluateWriteGuard } from "./guard.ts";
import { orchestratorInjection } from "./prompt.ts";
import { createPromptSlot, holdFirstPrompt } from "./routing.ts";
import type { RuntimeState } from "./runtime.ts";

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
  const slot = createPromptSlot();

  function emit(ctx: PiContext, notices: readonly PiNotice[]): void {
    for (const notice of notices) ctx.ui.notify(notice.message, notice.kind);
  }

  function notifyOnce(ctx: PiContext, key: string, notice: PiNotice): void {
    if (state === null || state.notified.has(key)) return;
    state.notified.add(key);
    ctx.ui.notify(notice.message, notice.kind);
  }

  /** Renew the writer lease; a fenced lease disables writes instead of writing behind it. */
  function renewLease(ctx: PiContext): void {
    if (state === null || state.lease === null || state.registry === null) return;
    try {
      heartbeatLease(state.lease.workspaceId, state.lease.generation, {
        dbPath: state.registry.dbPath,
      });
    } catch (error) {
      state.lease = null;
      notifyOnce(ctx, "lease-lost", {
        kind: "error",
        message: `pi-workspaces: the writer lease was lost or fenced (${errorMessage(error)}). Write-capable tools are blocked; run /workspace-status before continuing.`,
      });
    }
  }

  function closeState(): void {
    if (state === null) return;
    if (state.lease !== null && state.registry !== null) {
      try {
        releaseLease(state.lease.workspaceId, state.lease.generation, {
          dbPath: state.registry.dbPath,
        });
      } catch {
        // A fenced or already released lease must not throw during shutdown.
      }
    }
    state.registry?.close();
    state = null;
  }

  host.on("session_start", async (_event, ctx) => {
    closeState();
    const config = resolveConfig(host.getSettings());
    if (!config.enabled) return;

    const adapter = createGentleShellAdapter();
    adapter.discover(delegationToolDescriptors(host.getAllTools()));
    try {
      const boot = await bootstrapSession({
        ctx,
        config,
        adapter,
        settings: host.getSettings(),
        ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      });
      state = boot.state;
      emit(ctx, boot.notices);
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

  host.on("input", (event, ctx) => {
    return holdFirstPrompt({
      event,
      state,
      slot,
      send: (command) => host.sendUserMessage(command, { expandPromptTemplates: true }),
      notify: (notice) => ctx.ui.notify(notice.message, notice.kind),
    });
  });

  host.on("before_agent_start", (event, ctx) => {
    if (state === null) return undefined;
    renewLease(ctx);
    const injected = orchestratorInjection({
      enabled: true,
      config: state.config,
      adapter: state.adapter,
      binding: state.binding,
      hasLease: state.lease !== null,
      systemPrompt: event.systemPrompt,
    });
    return injected === null ? undefined : { systemPrompt: injected };
  });

  host.on("tool_call", async (event, ctx) => {
    if (state === null) return undefined;
    renewLease(ctx);
    const guard = evaluateWriteGuard({
      enabled: true,
      toolName: event.toolName,
      binding: state.binding,
      hasLease: state.lease !== null,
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

  host.on("tool_result", async (event, ctx) => {
    if (state === null) return;
    const notice = correlateCompletion({
      state,
      toolName: event.toolName,
      result: { details: event.details, content: event.content, isError: event.isError },
    });
    if (notice !== null) deliverIntegration(host, ctx, notice);
  });

  host.on("message_end", async (event, ctx) => {
    if (state === null) return;
    // Gentle Shell reports background completions as a custom message; there is no supported
    // pre-delivery hook, so the message is observed and a correlated status is reported instead.
    if (event.message.customType !== "gentle-agents.result") return;
    const notice = correlateCompletion({
      state,
      toolName: "subagent_run",
      result: { details: event.message.details, content: event.message.content, isError: false },
    });
    if (notice !== null) deliverIntegration(host, ctx, notice);
  });

  registerWorkspaceCommands(host, { state: () => state, slot });

  return {
    state: () => state,
    close: async () => {
      closeState();
    },
  };
}

/** Surface integration status without claiming a merge and without waking the agent twice. */
function deliverIntegration(host: PiHost, _ctx: PiContext, notice: PiNotice): void {
  host.sendMessage({
    customType: "pi-workspaces.integration",
    content: notice.message,
    display: true,
    details: { kind: notice.kind },
  });
}

/**
 * Pi calls the default export with its `ExtensionAPI`. The port above is a structural subset of
 * it (same event names, handler shapes and command signature); the cast keeps one boundary here
 * instead of leaking Pi's full type surface into the core wiring.
 */
export default function piWorkspaces(pi: ExtensionAPI): void {
  install(pi as unknown as PiHost);
}
