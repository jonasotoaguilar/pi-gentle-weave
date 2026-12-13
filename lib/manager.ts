/**
 * `/workspace` manager entry point (PRD 4.6).
 *
 * The command calls `createWorkspaceManager`, which opens the two-pane TUI through the public
 * `ctx.ui.custom()` surface with data loaded once. When the host has no interactive TUI surface, or
 * the manager cannot load, it reports a readable reason and the command falls back to the plain
 * registry list. The list never mutates state.
 */

import type { PiContext } from "./api.ts";
import { collectDiagnostics, renderDiagnostics } from "./diagnostics/index.ts";
import { externalWorktrees } from "./lifecycle/index.ts";
import { getLease } from "./registry/index.ts";
import type { DiscoveryState, RuntimeState, SessionBinding } from "./runtime.ts";
import {
  createManagerActions,
  createManagerComponent,
  loadManagerData,
  type ManagerCustomUi,
  type ManagerData,
} from "./tui/index.ts";

/** A switch the panel asked for; the command performs it after the overlay closes. */
export type ManagerSwitchRequest =
  | { kind: "resume"; sessionFile: string; label: string }
  | { kind: "new-conversation"; workspaceId: string; displayName: string };

export type WorkspaceManagerOutcome =
  | { kind: "closed" }
  | { kind: "unavailable"; reason: string }
  | { kind: "switch"; request: ManagerSwitchRequest };

/** The manager contract the command uses. */
export interface WorkspaceManager {
  open(): Promise<WorkspaceManagerOutcome>;
}

export interface WorkspaceManagerContext {
  state: RuntimeState;
  ctx: PiContext;
}

/** Reason reported when the host cannot open a custom TUI; the command then shows the registry list. */
export const MANAGER_FALLBACK_REASON =
  "the interactive /workspace manager needs the Pi TUI surface (ctx.ui.custom) and is unavailable in this host; showing the registry list instead.";

type CustomUi = NonNullable<ManagerCustomUi["custom"]>;

/** `ctx.ui.custom` when the host provides it; never assumed. */
function customUi(ctx: PiContext): CustomUi | null {
  const candidate = (ctx.ui as unknown as ManagerCustomUi).custom;
  return typeof candidate === "function" ? candidate.bind(ctx.ui) : null;
}

/**
 * Rows the lists may use: the overlay is capped at 85% of the terminal and Pi clips from the end,
 * so the header, the detail block, the footer and the frame must fit inside what is left.
 */
/** Columns the panel asks for; the host clamps it to a narrower terminal. */
const PANEL_WIDTH = 112;

function viewportFor(rows: number): number {
  return Math.max(3, Math.min(20, Math.floor(rows * 0.9) - 17));
}

export function createWorkspaceManager(context: WorkspaceManagerContext): WorkspaceManager {
  return {
    async open(): Promise<WorkspaceManagerOutcome> {
      const { state, ctx } = context;
      const custom = customUi(ctx);
      if (custom === null) return { kind: "unavailable", reason: MANAGER_FALLBACK_REASON };

      let data: ManagerData;
      try {
        data = await loadManagerData({
          registry: state.registry,
          repositoryId: state.repository?.id ?? null,
          sessionId: state.sessionId,
          currentWorkspaceId: state.binding.kind === "managed" ? state.binding.workspace.id : null,
          now: () => Date.now(),
          externalWorktrees: async () => {
            if (state.reconcile !== null) return state.reconcile.external;
            if (state.repository === null || state.registry === null) return [];
            return await externalWorktrees({
              repoPath: state.repository.primaryPath,
              registry: state.registry,
            });
          },
        });
      } catch (error) {
        return {
          kind: "unavailable",
          reason: `the workspace manager could not load registry data: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      if (data.unavailable !== null) {
        return { kind: "unavailable", reason: data.unavailable };
      }

      let request: ManagerSwitchRequest | null = null;
      const actions = createManagerActions(state, {
        resume: (sessionFile, label) => {
          request = { kind: "resume", sessionFile, label };
        },
        startConversation: (workspaceId, displayName) => {
          request = { kind: "new-conversation", workspaceId, displayName };
        },
      });
      try {
        await custom(
          (tui, theme, _keybindings, done) =>
            createManagerComponent({
              data,
              actions,
              theme,
              done,
              requestRender: () => tui.requestRender(),
              viewport: viewportFor(tui.terminal?.rows ?? 24),
            }),
          {
            overlay: true,
            blocked: { kind: "question", message: "workspace manager" },
            // As wide as the list and the detail column need, not the terminal; the height follows the
            // content up to what the terminal leaves.
            overlayOptions: {
              anchor: "center",
              width: PANEL_WIDTH,
              minWidth: 60,
              maxHeight: "92%",
            },
          },
        );
      } catch (error) {
        return {
          kind: "unavailable",
          reason: `the interactive manager could not open: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      // The overlay is gone now, so the caller can replace the session safely.
      if (request !== null) return { kind: "switch", request };
      return { kind: "closed" };
    },
  };
}

const FILTERS = [
  ["active", ["active"]],
  ["provisional", ["provisional"]],
  ["suspended", ["suspended"]],
  ["archived or missing", ["archived", "missing"]],
] as const;

/** Minimal list view: grouped by lifecycle, current workspace marked, no state changes. */
export function workspaceListLines(state: RuntimeState): string[] {
  const lines = ["pi-workspaces: managed workspaces"];
  const registry = state.registry;
  const repository = state.repository;
  if (registry === null || repository === null) {
    lines.push("- registry unavailable for this session");
    return lines;
  }

  const currentId = state.binding.kind === "managed" ? state.binding.workspace.id : null;
  const workspaces = registry.workspaces
    .list({ repositoryId: repository.id, kind: "root" })
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  for (const [label, lifecycles] of FILTERS) {
    const matching = workspaces.filter((workspace) =>
      (lifecycles as readonly string[]).includes(workspace.lifecycle),
    );
    if (matching.length === 0) continue;
    lines.push(`${label}:`);
    for (const workspace of matching) {
      const marker = workspace.id === currentId ? " (current)" : "";
      const sessions = registry.associations.listForWorkspace(workspace.id).length;
      const branch = workspace.branch ?? "detached";
      lines.push(
        `  * ${workspace.displayName}${marker} [${workspace.lifecycle}] branch=${branch} sessions=${sessions} path=${workspace.path}`,
      );
    }
  }
  if (lines.length === 1) {
    lines.push("- none yet; create one with N");
  }
  return lines;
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
 * The diagnostics report `/workspace-status` prints: the structured report from
 * `lib/diagnostics/`, rendered as stable `key: value` lines.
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
    "recovery actions: /workspace (alt+e) opens the manager, where N creates a workspace and switches into it, Enter opens one, Enter on a recovery row restores it and C previews the scoped cleanup.",
  ];
}
