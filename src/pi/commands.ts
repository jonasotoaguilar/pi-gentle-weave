/**
 * User-facing commands wired into Pi (PRD 4.6 and section 12).
 *
 * `/workspace` opens the manager seam, `/workspace-new` creates a durable root workspace,
 * `/workspace-restore` restores an archived workspace from its recorded branch and revision,
 * `/workspace-status` reports adapter capabilities, mapping, leases, integrations, discovery and
 * recovery state, and `/workspace-cleanup` previews eligible provisional workspaces, asks for
 * confirmation and then executes exactly that previewed plan.
 */

import { existsSync } from "node:fs";
import { collectDiagnostics, renderDiagnostics } from "../core/diagnostics/index.ts";
import { createRootWorkspace } from "../core/lifecycle/index.ts";
import { getLease } from "../core/registry/index.ts";
import type { PiCommandContext, PiCommandDefinition, PiContext, PiHost } from "./api.ts";
import { describePreview, loadCleanupEngine } from "./cleanup.ts";
import { createWorkspaceManager, workspaceListLines } from "./manager.ts";
import {
  archivedRestoreCandidates,
  findRootWorkspace,
  type RestoreCandidate,
  restoreWorkspace,
} from "./restore.ts";
import {
  createPromptSlot,
  type PromptSlot,
  resumeConversation,
  routeFirstPrompt,
  routeNonce,
  startConversationInWorkspace,
} from "./routing.ts";
import type { DiscoveryState, RuntimeState, SessionBinding } from "./runtime.ts";

export interface CommandDeps {
  state(): RuntimeState | null;
  /** Single-flight slot of held first prompts, shared with the `input` handler. */
  slot: PromptSlot;
}

const DISABLED_MESSAGE =
  "pi-workspaces: workspace isolation is disabled by configuration (piWorkspaces.enabled=false); nothing was created or changed.";

function unavailableMessage(state: RuntimeState): string {
  const reason =
    state.binding.kind === "unavailable" ? state.binding.reason : "the repository is unresolved";
  return `pi-workspaces: workspace isolation is unavailable for this session (${reason}); no workspace was created.`;
}

function describeBinding(binding: SessionBinding): string {
  switch (binding.kind) {
    case "managed":
      return `managed(${binding.workspace.displayName}) path=${binding.workspace.path} lifecycle=${binding.workspace.lifecycle} branch=${binding.workspace.branch ?? "detached"}`;
    case "primary":
      return `primary(unbound) path=${binding.primaryPath}`;
    case "missing":
      return `missing(${binding.path ?? binding.workspace?.id ?? "unknown"})`;
    case "unmanaged":
      return `unmanaged path=${binding.path}`;
    case "unavailable":
      return `unavailable reason=${binding.reason}`;
  }
}

/** One stable line for the startup discovery outcome, including why it could not run. */
function describeDiscovery(discovery: DiscoveryState): string {
  if (discovery.unavailable !== null) return `unavailable (${discovery.unavailable})`;
  return `sessionDir=${discovery.sessionDir} source=${discovery.source} imported=${discovery.imported} skipped=${discovery.skipped}`;
}

/**
 * Diagnostics for `/workspace-status`: the structured report from `src/core/diagnostics`,
 * rendered as stable `key: value` lines.
 */
export function diagnosticsLines(state: RuntimeState): string[] {
  const { config, adapter, registry, repository } = state;
  const workspaces =
    registry === null
      ? []
      : registry.workspaces.list(repository === null ? {} : { repositoryId: repository.id });
  const workspaceIds = new Set(workspaces.map((workspace) => workspace.id));
  const boundWorkspaceId = state.binding.kind === "managed" ? state.binding.workspace.id : null;
  const lease =
    registry === null || boundWorkspaceId === null
      ? null
      : getLease(boundWorkspaceId, { dbPath: registry.dbPath });

  const report = collectDiagnostics({
    config,
    adapter: { name: adapter.name, version: adapter.version, discovery: adapter.discovery },
    repository:
      repository === null
        ? null
        : {
            id: repository.id,
            commonDir: repository.commonDir,
            primaryPath: repository.primaryPath,
            createdAt: 0,
          },
    stateDir: state.stateDir,
    registryPath: registry?.dbPath ?? `${state.stateDir}/registry.db`,
    session: {
      id: state.sessionId,
      cwd: state.binding.kind === "managed" ? state.binding.workspace.path : null,
      workspaceId: boundWorkspaceId,
    },
    workspaces,
    lease,
    delegations:
      registry === null
        ? []
        : registry.delegations
            .list()
            .filter((delegation) => workspaceIds.has(delegation.parentWorkspaceId)),
    journal: registry === null ? [] : registry.journal.list(),
  });

  return [
    "pi-workspaces status",
    `binding: ${describeBinding(state.binding)}`,
    `recovery: ${
      state.reconcile === null
        ? "reconciliation was not run for this session"
        : `finished=${state.reconcile.finished.length} failed=${state.reconcile.failed.length} missing=${state.reconcile.missing.length} moved=${state.reconcile.moved.length} external=${state.reconcile.external.length}`
    }`,
    `discovery: ${describeDiscovery(state.discovery)}`,
    ...renderDiagnostics(report),
    "recovery actions: send a prompt to create and route a provisional workspace automatically; /workspace lists and manages workspaces and conversations; /workspace-new creates a workspace; /workspace-restore restores an archived workspace from its recorded branch and revision; /workspace-cleanup previews and removes eligible provisional workspaces.",
  ];
}

export function parseNewWorkspaceArgs(args: string): {
  name: string | null;
  base: string | null;
  error: string | null;
} {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  let name: string | null = null;
  let base: string | null = null;
  const positional: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token === "--name") {
      const value = tokens[index + 1];
      if (value === undefined) return { name, base, error: "--name requires a value" };
      name = value;
      index += 1;
    } else if (token === "--base") {
      const value = tokens[index + 1];
      if (value === undefined) return { name, base, error: "--base requires a value" };
      base = value;
      index += 1;
    } else if (token.startsWith("--")) {
      return { name, base, error: `unknown option ${token}` };
    } else {
      positional.push(token);
    }
  }
  if (name === null && positional[0] !== undefined) name = positional[0];
  if (base === null && positional[1] !== undefined) base = positional[1];
  return { name, base, error: null };
}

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

async function runWorkspaceNew(args: string, ctx: PiContext, deps: CommandDeps): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  const registry = state.registry;
  const repository = state.repository;
  if (registry === null || repository === null) {
    ctx.ui.notify(unavailableMessage(state), "error");
    return;
  }
  const parsed = parseNewWorkspaceArgs(args);
  if (parsed.error !== null) {
    ctx.ui.notify(`pi-workspaces: ${parsed.error}; /workspace-new [name] [base]`, "error");
    return;
  }
  try {
    const created = await createRootWorkspace({
      registry,
      config: state.config,
      lockDir: state.stateDir,
      repoPath: repository.primaryPath,
      name: parsed.name,
      base: parsed.base,
      provenance: "manual",
    });
    ctx.ui.notify(
      `pi-workspaces: created workspace ${created.displayName} at ${created.path} (branch ${created.branch ?? "detached"}). This Pi process keeps its current working directory; start Pi there (pi-workspaces in the primary checkout, or cd ${created.path} && pi) to use it.`,
      "info",
    );
  } catch (error) {
    ctx.ui.notify(
      `pi-workspaces: could not create a workspace: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
  }
}

async function runWorkspaceStatus(_args: string, ctx: PiContext, deps: CommandDeps): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  for (const line of diagnosticsLines(state)) ctx.ui.notify(line, "info");
}

async function runWorkspaceCleanup(
  _args: string,
  ctx: PiContext,
  deps: CommandDeps,
): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  const repository = state.repository;
  const registry = state.registry;
  if (repository === null || registry === null) {
    ctx.ui.notify(unavailableMessage(state), "warning");
    return;
  }
  const engine = loadCleanupEngine();
  const request = {
    scope: "project" as const,
    repoPath: repository.primaryPath,
    registry,
    config: state.config,
    currentWorkspaceId: state.binding.kind === "managed" ? state.binding.workspace.id : null,
  };
  // Preview first; nothing is removed before an explicit confirmation of the previewed plan.
  let preview: Awaited<ReturnType<typeof engine.preview>>;
  try {
    preview = await engine.preview(request);
  } catch (error) {
    ctx.ui.notify(
      `pi-workspaces: could not preview cleanup: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
    return;
  }
  if (preview.totals.eligible === 0) {
    ctx.ui.notify(
      `pi-workspaces: no eligible workspaces in scope (${describePreview(preview)}).`,
      "info",
    );
    return;
  }
  const confirmed = await ctx.ui.confirm(
    "Cleanup eligible provisional workspaces?",
    `${describePreview(preview)}. Sessions, branches and unpublished work are preserved; nothing is removed without this confirmation.`,
  );
  if (!confirmed) {
    ctx.ui.notify("pi-workspaces: cleanup cancelled; nothing was modified.", "info");
    return;
  }
  const summary = await engine.execute(request, preview);
  ctx.ui.notify(
    `pi-workspaces: cleanup removed=${summary.removed.length} archived=${summary.archived.length} skipped=${summary.skipped.length} failed=${summary.failed.length} preserved-sessions=${summary.preservedSessions} sessions-deleted=${summary.sessionDeletions}.`,
    summary.failed.length === 0 ? "info" : "warning",
  );
}

function restoreCandidateLines(candidates: readonly RestoreCandidate[]): string[] {
  return candidates.map(({ workspace, branch, revision }) => {
    return `  * ${workspace.displayName} branch=${branch ?? "detached"} revision=${revision ?? "unrecorded"} path=${workspace.path}`;
  });
}

async function runWorkspaceRestore(args: string, ctx: PiContext, deps: CommandDeps): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  const registry = state.registry;
  const repository = state.repository;
  if (registry === null || repository === null) {
    ctx.ui.notify(unavailableMessage(state), "warning");
    return;
  }

  const candidates = archivedRestoreCandidates(registry, repository.id);
  const reference = args.trim();
  if (reference === "") {
    if (candidates.length === 0) {
      ctx.ui.notify(
        "pi-workspaces: no archived workspaces in this repository; nothing to restore.",
        "info",
      );
      return;
    }
    ctx.ui.notify(
      "pi-workspaces: archived workspaces (restore with /workspace-restore <name or id>):",
      "info",
    );
    for (const line of restoreCandidateLines(candidates)) ctx.ui.notify(line, "info");
    return;
  }

  const workspace = findRootWorkspace(registry, repository.id, reference);
  if (workspace === null) {
    ctx.ui.notify(
      `pi-workspaces: unknown workspace "${reference}"; /workspace-restore [name or id]`,
      "error",
    );
    for (const line of restoreCandidateLines(candidates)) ctx.ui.notify(line, "info");
    return;
  }

  const wantsRecreation = workspace.lifecycle === "archived" && !existsSync(workspace.path);
  if (wantsRecreation) {
    const candidate = candidates.find((entry) => entry.workspace.id === workspace.id);
    const confirmed = await ctx.ui.confirm(
      `Restore workspace ${workspace.displayName}?`,
      `Its directory is recreated at ${workspace.path} from the recorded branch ${
        candidate?.branch ?? "detached"
      } and revision; nothing is deleted and its sessions, ODD metadata and conversation associations are preserved.`,
    );
    if (!confirmed) {
      ctx.ui.notify("pi-workspaces: restore cancelled; nothing was modified.", "info");
      return;
    }
  }

  const outcome = await restoreWorkspace(state, workspace.id);
  ctx.ui.notify(outcome.message, outcome.kind);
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
  "workspace-new": {
    description: "Create a managed workspace: /workspace-new [name] [base]",
    handler: runWorkspaceNew,
  },
  "workspace-restore": {
    description: "Restore an archived workspace: /workspace-restore [name or id]",
    handler: runWorkspaceRestore,
  },
  "workspace-status": {
    description: "Show workspace isolation diagnostics",
    handler: runWorkspaceStatus,
  },
  "workspace-cleanup": {
    description: "Preview and remove eligible provisional workspaces",
    handler: runWorkspaceCleanup,
  },
};

/** Register the workspace commands on a Pi host. */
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
