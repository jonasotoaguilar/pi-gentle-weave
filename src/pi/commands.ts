/**
 * User-facing commands wired into Pi (PRD 4.6 and section 12).
 *
 * `/workspace` opens the manager seam, `/workspace-new` creates a durable root workspace,
 * `/workspace-status` reports adapter capabilities, mapping, leases, integrations and recovery
 * state, and `/workspace-cleanup` previews eligible provisional workspaces, asks for confirmation
 * and then executes exactly that previewed plan.
 */

import { GENTLE_SHELL_TARGET_VERSION, PI_TARGET_VERSION } from "../core/adapter/index.ts";
import { createRootWorkspace } from "../core/lifecycle/index.ts";
import { getLease } from "../core/registry/index.ts";
import type { PiCommandDefinition, PiContext, PiHost } from "./api.ts";
import { describePreview, loadCleanupEngine } from "./cleanup.ts";
import { createWorkspaceManager, workspaceListLines } from "./manager.ts";
import type { RuntimeState, SessionBinding } from "./runtime.ts";

export interface CommandDeps {
  state(): RuntimeState | null;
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

/** Diagnostics for `/workspace-status`; pure read of the runtime and the registry. */
export function diagnosticsLines(state: RuntimeState): string[] {
  const { config, adapter, registry, repository, reconcile } = state;
  const lines: string[] = ["pi-workspaces status"];
  lines.push(`enabled=${config.enabled} strict=${config.strict} adapterSetting=${config.adapter}`);
  lines.push(
    `versions: pi=${PI_TARGET_VERSION} gentle-shell=${GENTLE_SHELL_TARGET_VERSION} adapter=${adapter.name}@${adapter.version} registry-schema=${registry?.schemaVersion ?? "unavailable"}`,
  );
  const capabilities = Object.entries(adapter.discovery.capabilities)
    .map(([name, status]) => `${name}=${status}`)
    .join(" ");
  lines.push(`adapter: present=${adapter.discovery.present} ${capabilities}`);
  lines.push(
    repository === null
      ? "repository: unavailable"
      : `repository: id=${repository.id} primary=${repository.primaryPath}`,
  );
  lines.push(`session: ${state.sessionId} binding=${describeBinding(state.binding)}`);

  if (registry === null) {
    lines.push("registry: unavailable");
    lines.push("leases: unavailable");
    lines.push("pending integrations: unavailable");
  } else {
    const ownLease =
      state.binding.kind === "managed" && state.lease !== null
        ? getLease(state.binding.workspace.id, { dbPath: registry.dbPath })
        : null;
    lines.push(
      ownLease === null
        ? "lease: none held by this session"
        : `lease: generation=${ownLease.generation} owner-session=${ownLease.ownerSessionId} owner-pid=${ownLease.ownerPid}`,
    );

    const workspaceIds = new Set(
      registry.workspaces
        .list(repository === null ? {} : { repositoryId: repository.id })
        .map((workspace) => workspace.id),
    );
    const heldLeases = [...workspaceIds].filter(
      (id) => getLease(id, { dbPath: registry.dbPath }) !== null,
    ).length;
    lines.push(`leases: ${heldLeases} held in this repository`);

    const delegations = registry.delegations
      .list()
      .filter((delegation) => workspaceIds.has(delegation.parentWorkspaceId));
    const pending = delegations.filter(
      (delegation) =>
        delegation.integrationStatus === "pending" ||
        delegation.integrationStatus === "integrating",
    );
    lines.push(
      `pending integrations: ${pending.length}${
        pending.length === 0 ? "" : ` (${pending.map((entry) => entry.id).join(", ")})`
      }`,
    );
    const conflicts = delegations.filter(
      (delegation) => delegation.integrationStatus === "conflict",
    );
    if (conflicts.length > 0) {
      lines.push(`integration conflicts: ${conflicts.map((entry) => entry.id).join(", ")}`);
    }
    lines.push(`incomplete journal entries: ${registry.journal.listIncomplete().length}`);
  }

  lines.push(
    reconcile === null
      ? "recovery: reconciliation was not run for this session"
      : `recovery: finished=${reconcile.finished.length} failed=${reconcile.failed.length} missing=${reconcile.missing.length} moved=${reconcile.moved.length} external=${reconcile.external.length}`,
  );

  const unsupported = Object.entries(adapter.discovery.capabilities)
    .filter(([, status]) => status === "unsupported")
    .map(([name]) => name);
  lines.push(
    unsupported.length === 0
      ? "unsupported: none reported"
      : `unsupported: ${unsupported.join(", ")}`,
  );
  lines.push(
    "recovery actions: /workspace-new creates a workspace; /workspace lists managed workspaces; /workspace-cleanup previews and removes eligible provisional workspaces; start the pi-workspaces launcher to run Pi inside a managed workspace.",
  );
  return lines;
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

async function runWorkspace(_args: string, ctx: PiContext, deps: CommandDeps): Promise<void> {
  const state = deps.state();
  if (state === null) {
    ctx.ui.notify(DISABLED_MESSAGE, "info");
    return;
  }
  const outcome = await createWorkspaceManager({ state, ctx }).open();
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

const COMMANDS: Readonly<
  Record<
    string,
    {
      description: string;
      handler: (args: string, ctx: PiContext, deps: CommandDeps) => Promise<void>;
    }
  >
> = {
  workspace: { description: "List and manage isolated workspaces", handler: runWorkspace },
  "workspace-new": {
    description: "Create a managed workspace: /workspace-new [name] [base]",
    handler: runWorkspaceNew,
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

/** Register the four workspace commands on a Pi host. */
export function registerWorkspaceCommands(host: PiHost, deps: CommandDeps): void {
  for (const [name, definition] of Object.entries(COMMANDS)) {
    const command: PiCommandDefinition = {
      description: definition.description,
      handler: (args, ctx) => definition.handler(args, ctx, deps),
    };
    host.registerCommand(name, command);
  }
}
