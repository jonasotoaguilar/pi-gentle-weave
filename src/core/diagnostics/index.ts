/**
 * Diagnostics (PRD section 12): a structured, read-only report of the delegation adapter, the
 * pinned targets, the session's workspace mapping, pending integrations, unresolved journal
 * entries, the durable state layout and the effective configuration, plus an explicit list of
 * unavailable capabilities with their reason.
 *
 * The collector is pure and Pi-independent: the caller injects every slice (the adapter result,
 * the registry rows, the path probe), so the same function drives the diagnostic command and the
 * tests and performs no I/O of its own. Identifiers, paths and statuses are reported; credentials,
 * file contents, journal payloads and hook commands never are.
 */

import {
  type DelegationCapabilities,
  type DiscoveryResult,
  GENTLE_SHELL_TARGETS,
  undiscoveredCapabilities,
  unsupportedWriteCapablePaths,
} from "../adapter/index.ts";
import type { WorkspaceConfig } from "../config.ts";
import type { JournalState } from "../registry/index.ts";
import type {
  AgentRole,
  DelegationRecord,
  JournalEntry,
  LeaseRecord,
  Lifecycle,
  Provenance,
  RepositoryRecord,
  RolePolicy,
  WorkspaceKind,
  WorkspaceRecord,
} from "../types.ts";

/** Whether a capability is proven, explicitly absent, or simply not discovered yet. */
export type CapabilityVerdict = "supported" | "unsupported" | "unknown";

/** Capabilities the adapter investigates, in report order. */
export const DIAGNOSTIC_CAPABILITIES: readonly (keyof DelegationCapabilities)[] = [
  "toolCallMutation",
  "backgroundMode",
  "nestedDelegation",
  "continuation",
  "batchLaunch",
  "completionHook",
];

/** Why a capability the product would use is not available. */
const CAPABILITY_REASONS: Readonly<Record<keyof DelegationCapabilities, string>> = {
  toolCallMutation:
    "launch arguments cannot be rewritten, so the working directory of a delegation cannot be injected",
  backgroundMode: "background launches cannot be correlated with their workspace",
  nestedDelegation:
    "a delegated agent could launch an unisolated writer, so nested delegation is refused",
  continuation: "a finished task cannot be continued in its correlated workspace",
  batchLaunch: "agents launched from one message would share one workspace",
  completionHook: "native completion results cannot be enriched before the model sees them",
};

/**
 * Recovery action of an unresolved journal entry, keyed by its operation. The fallback never
 * guesses at an operation it does not know.
 */
const JOURNAL_RECOVERY: Readonly<Record<string, string>> = {
  publish: "replay a complete publication or roll back a partial one",
  workspace_create: "confirm or clean up the interrupted provisional workspace",
  workspace_remove: "retry the guarded, archival-first removal",
  workspace_tombstone: "retry the interrupted removal",
  workspace_relocate: "confirm or revert the pending physical relocation",
  workspace_reconcile: "re-run the repository startup reconciliation",
  workspace_external_move: "re-run the repository startup reconciliation",
  workspace_adopt: "re-run the repository startup reconciliation",
  workspace_rename: "re-apply or discard the interrupted rename",
  workspace_resume: "retry the resume transition",
  workspace_suspend: "retry the suspend transition",
  session_identity: "complete or discard the interrupted session naming",
  cleanup_remove: "re-run the cleanup preview and retry the interrupted candidate",
};

const JOURNAL_RECOVERY_FALLBACK = "inspect the journal entry before retrying the operation";

/**
 * Why a recorded integration status still needs an action from the user or the orchestrator.
 * Statuses outside this map are settled and are never listed as pending.
 */
const INTEGRATION_RECOVERY: Readonly<
  Partial<Record<DelegationRecord["integrationStatus"], string>>
> = {
  pending: "reconcile the changeset into the parent workspace",
  integrating: "recover the interrupted integration before any other publication",
  conflict: "resolve the conflicting paths, then retry or discard the changeset",
  failed: "inspect the recorded failure, then retry or discard the changeset",
};

/** Adapter information the report shows. `discovery` is null until discovery has run. */
export interface DiagnosticsAdapter {
  name: string;
  version: string;
  discovery: DiscoveryResult | null;
}

/** The conversation this report belongs to. */
export interface DiagnosticsSession {
  id: string;
  /** Cwd recorded by the runtime, or null when it is unknown. */
  cwd: string | null;
  /** Workspace the registry associates with this conversation, or null when unbound. */
  workspaceId: string | null;
}

/** Everything the report reads. Every slice is a value: the collector performs no I/O. */
export interface DiagnosticsDeps {
  config: WorkspaceConfig;
  adapter: DiagnosticsAdapter;
  /** Repository the session belongs to, or null when none was resolved. */
  repository: RepositoryRecord | null;
  /** Durable state directory holding the registry and the lock files. */
  stateDir: string;
  registryPath: string;
  session: DiagnosticsSession | null;
  /** Known workspaces of the repository. */
  workspaces: readonly WorkspaceRecord[];
  /** Writer lease held by this session, when it holds one. */
  lease: LeaseRecord | null;
  /** Delegations recorded for the repository. */
  delegations: readonly DelegationRecord[];
  /** Journal entries recorded for the repository, finished or not. */
  journal: readonly JournalEntry[];
  /** Path existence probe; defaults to reporting every recorded path as absent. */
  pathExists?: (path: string) => boolean;
}

export interface DiagnosticsCapability {
  name: keyof DelegationCapabilities;
  verdict: CapabilityVerdict;
}

/** Where the session's recorded cwd places it. `missing` is a recovery case, never a fallback. */
export type SessionMapping = "bound" | "missing" | "unbound" | "none";

export interface DiagnosticsSessionReport {
  id: string;
  cwd: string | null;
  mapping: SessionMapping;
  /** The cwd is the protected primary checkout: writes are blocked there by design. */
  primaryCheckout: boolean;
}

export interface DiagnosticsWorkspaceMapping {
  workspaceId: string;
  displayName: string;
  path: string;
  branch: string | null;
  lifecycle: Lifecycle;
  provenance: Provenance;
  kind: WorkspaceKind;
  pathExists: boolean;
  lease: { generation: number; ownerSessionId: string; ownerPid: number } | null;
}

export interface DiagnosticsPendingIntegration {
  delegationId: string;
  workspaceId: string | null;
  role: AgentRole;
  executionStatus: DelegationRecord["executionStatus"];
  integrationStatus: DelegationRecord["integrationStatus"];
  recovery: string;
}

export interface DiagnosticsJournalRecord {
  id: number;
  scope: string;
  operation: string;
  state: JournalState;
  recovery: string;
}

/** Effective configuration. Hook commands are replaced by their definition count. */
export interface DiagnosticsConfig {
  enabled: boolean;
  rolePolicies: Record<AgentRole, RolePolicy>;
  strict: boolean;
  adapter: WorkspaceConfig["adapter"];
  layout: WorkspaceConfig["layout"];
  naming: WorkspaceConfig["naming"];
  relocation: WorkspaceConfig["relocation"];
  provisioning: WorkspaceConfig["provisioning"];
  hooks: Record<string, number>;
  retention: WorkspaceConfig["retention"];
  debug: boolean;
}

export interface DiagnosticsUnavailable {
  id: string;
  reason: string;
}

export interface DiagnosticsReport {
  adapter: {
    name: string;
    version: string;
    discovered: boolean;
    capabilities: DiagnosticsCapability[];
  };
  targets: { pi: string; gentleShell: string };
  repository: { id: string; primaryPath: string; commonDir: string } | null;
  state: { dir: string; registryPath: string };
  session: DiagnosticsSessionReport | null;
  workspace: DiagnosticsWorkspaceMapping | null;
  pendingIntegrations: DiagnosticsPendingIntegration[];
  unresolvedJournal: DiagnosticsJournalRecord[];
  config: DiagnosticsConfig;
  unavailable: DiagnosticsUnavailable[];
}

/** A workspace is usable only while it is neither archived nor already gone. */
function isUsable(workspace: WorkspaceRecord): boolean {
  return workspace.lifecycle !== "archived" && workspace.lifecycle !== "missing";
}

function capabilityVerdicts(discovery: DiscoveryResult | null): DiagnosticsCapability[] {
  const capabilities = discovery?.capabilities ?? undiscoveredCapabilities();
  return DIAGNOSTIC_CAPABILITIES.map((name) => ({
    name,
    verdict: discovery === null ? "unknown" : capabilities[name],
  }));
}

function configSummary(config: WorkspaceConfig): DiagnosticsConfig {
  const hooks: Record<string, number> = {};
  for (const [name, definitions] of Object.entries(config.hooks)) {
    if (definitions === undefined) continue;
    hooks[name] = definitions.length;
  }
  return {
    enabled: config.enabled,
    rolePolicies: config.rolePolicies,
    strict: config.strict,
    adapter: config.adapter,
    layout: config.layout,
    naming: config.naming,
    relocation: config.relocation,
    provisioning: config.provisioning,
    hooks,
    retention: config.retention,
    debug: config.debug,
  };
}

/** Workspace mapping of the current session, with its lease when the session holds one. */
function workspaceMapping(
  deps: DiagnosticsDeps,
): { session: DiagnosticsSessionReport; workspace: DiagnosticsWorkspaceMapping | null } | null {
  if (deps.session === null) return null;
  const pathExists = deps.pathExists ?? (() => false);
  const associated =
    deps.session.workspaceId === null
      ? null
      : (deps.workspaces.find((workspace) => workspace.id === deps.session?.workspaceId) ?? null);

  const primaryCheckout =
    deps.repository !== null && deps.session.cwd === deps.repository.primaryPath;

  if (associated === null) {
    return {
      session: {
        id: deps.session.id,
        cwd: deps.session.cwd,
        mapping: "unbound",
        primaryCheckout,
      },
      workspace: null,
    };
  }

  const exists = pathExists(associated.path);
  const usable = isUsable(associated) && exists;
  const lease =
    deps.lease !== null && deps.lease.workspaceId === associated.id
      ? {
          generation: deps.lease.generation,
          ownerSessionId: deps.lease.ownerSessionId,
          ownerPid: deps.lease.ownerPid,
        }
      : null;

  return {
    session: {
      id: deps.session.id,
      cwd: deps.session.cwd,
      mapping: usable ? "bound" : "missing",
      primaryCheckout,
    },
    workspace: {
      workspaceId: associated.id,
      displayName: associated.displayName,
      path: associated.path,
      branch: associated.branch,
      lifecycle: associated.lifecycle,
      provenance: associated.provenance,
      kind: associated.kind,
      pathExists: exists,
      lease,
    },
  };
}

/** Why the bound workspace is unusable; the reasons mirror the classification order. */
function unusableReasons(workspace: DiagnosticsWorkspaceMapping): string {
  const reasons: string[] = [];
  if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
    reasons.push(`the registry lifecycle is ${workspace.lifecycle}`);
  }
  if (!workspace.pathExists) reasons.push("its directory no longer exists");
  if (reasons.length === 0) reasons.push("its recording is incomplete");
  const detail = reasons.join("; ");
  return `the workspace recorded for this conversation is unusable (${detail}); writes stay blocked until it is restored`;
}

function unavailableCapabilities(
  deps: DiagnosticsDeps,
  session: DiagnosticsSessionReport | null,
  workspace: DiagnosticsWorkspaceMapping | null,
): DiagnosticsUnavailable[] {
  const unavailable: DiagnosticsUnavailable[] = [];
  if (!deps.config.enabled) {
    unavailable.push({
      id: "isolation",
      reason:
        "workspace isolation is disabled by configuration, so write-capable launches are not isolated",
    });
  }

  const discovery = deps.adapter.discovery;
  if (discovery === null) {
    unavailable.push({
      id: "delegation",
      reason:
        "the delegation adapter has not been discovered yet, so no launch is intercepted or isolated",
    });
  } else {
    if (!discovery.present) {
      unavailable.push({
        id: "delegation",
        reason: "the delegation system was not found, so no launch is intercepted or isolated",
      });
    }
    for (const name of DIAGNOSTIC_CAPABILITIES) {
      if (discovery.capabilities[name] === "supported") continue;
      unavailable.push({ id: `capability:${name}`, reason: CAPABILITY_REASONS[name] });
    }
    for (const path of unsupportedWriteCapablePaths(discovery)) {
      unavailable.push({ id: path.id, reason: path.reason });
    }
  }

  if (session !== null && session.mapping === "missing" && workspace !== null) {
    unavailable.push({ id: "workspace-writes", reason: unusableReasons(workspace) });
  }
  if (deps.repository === null) {
    unavailable.push({
      id: "primary-guard",
      reason:
        "no protected primary checkout was resolved, so the primary-checkout write guard is inactive",
    });
  }
  return unavailable;
}

/**
 * Build the diagnostic report from injected state. Nothing here reads the filesystem, the
 * registry or the environment: the caller decides what is visible.
 */
export function collectDiagnostics(deps: DiagnosticsDeps): DiagnosticsReport {
  const mapping = workspaceMapping(deps);
  const capabilities = capabilityVerdicts(deps.adapter.discovery);
  const pendingIntegrations = deps.delegations.flatMap((delegation) => {
    const recovery = INTEGRATION_RECOVERY[delegation.integrationStatus];
    if (recovery === undefined) return [];
    return [
      {
        delegationId: delegation.id,
        workspaceId: delegation.childWorkspaceId,
        role: delegation.role,
        executionStatus: delegation.executionStatus,
        integrationStatus: delegation.integrationStatus,
        recovery,
      },
    ];
  });
  const unresolvedJournal = deps.journal
    .filter((entry) => entry.state === "started")
    .map((entry) => ({
      id: entry.id,
      scope: entry.scope,
      operation: entry.operation,
      state: entry.state,
      recovery: JOURNAL_RECOVERY[entry.operation] ?? JOURNAL_RECOVERY_FALLBACK,
    }));

  return {
    adapter: {
      name: deps.adapter.name,
      version: deps.adapter.version,
      discovered: deps.adapter.discovery !== null,
      capabilities,
    },
    targets: { pi: GENTLE_SHELL_TARGETS.pi, gentleShell: GENTLE_SHELL_TARGETS.gentleShell },
    repository:
      deps.repository === null
        ? null
        : {
            id: deps.repository.id,
            primaryPath: deps.repository.primaryPath,
            commonDir: deps.repository.commonDir,
          },
    state: { dir: deps.stateDir, registryPath: deps.registryPath },
    session: mapping?.session ?? null,
    workspace: mapping?.workspace ?? null,
    pendingIntegrations,
    unresolvedJournal,
    config: configSummary(deps.config),
    unavailable: unavailableCapabilities(
      deps,
      mapping?.session ?? null,
      mapping?.workspace ?? null,
    ),
  };
}

const NONE = "<none>";

function flag(value: boolean): string {
  return value ? "yes" : "no";
}

/**
 * Render the report as one `key: value` pair per line, in a fixed order.
 *
 * The format is stable so it can be grepped and diffed; repeated keys (`integration`, `journal`,
 * `unavailable`, `config.provisioning.allowlist`, `config.hook.*`) are prefixed with a count line.
 */
export function renderDiagnostics(report: DiagnosticsReport): string[] {
  const lines: string[] = [
    `adapter.name: ${report.adapter.name}`,
    `adapter.version: ${report.adapter.version}`,
    `adapter.discovered: ${flag(report.adapter.discovered)}`,
  ];
  for (const capability of report.adapter.capabilities) {
    lines.push(`adapter.capability.${capability.name}: ${capability.verdict}`);
  }
  lines.push(
    `target.pi: ${report.targets.pi}`,
    `target.gentleShell: ${report.targets.gentleShell}`,
    `repository.id: ${report.repository?.id ?? NONE}`,
    `repository.primary: ${report.repository?.primaryPath ?? NONE}`,
    `repository.commonDir: ${report.repository?.commonDir ?? NONE}`,
    `state.dir: ${report.state.dir}`,
    `state.registry: ${report.state.registryPath}`,
    `session.id: ${report.session?.id ?? NONE}`,
    `session.cwd: ${report.session?.cwd ?? NONE}`,
    `session.mapping: ${report.session?.mapping ?? "none"}`,
    `session.primaryCheckout: ${flag(report.session?.primaryCheckout ?? false)}`,
  );

  const workspace = report.workspace;
  lines.push(
    `workspace.id: ${workspace?.workspaceId ?? NONE}`,
    `workspace.name: ${workspace?.displayName ?? NONE}`,
    `workspace.path: ${workspace?.path ?? NONE}`,
    `workspace.branch: ${workspace?.branch ?? NONE}`,
    `workspace.lifecycle: ${workspace?.lifecycle ?? NONE}`,
    `workspace.provenance: ${workspace?.provenance ?? NONE}`,
    `workspace.kind: ${workspace?.kind ?? NONE}`,
    `workspace.pathExists: ${flag(workspace?.pathExists ?? false)}`,
    `workspace.lease: ${
      workspace?.lease === null || workspace === null
        ? NONE
        : `generation=${workspace.lease.generation} session=${workspace.lease.ownerSessionId} pid=${workspace.lease.ownerPid}`
    }`,
    `integration.count: ${report.pendingIntegrations.length}`,
  );
  for (const integration of report.pendingIntegrations) {
    lines.push(
      `integration: ${integration.delegationId} workspace=${integration.workspaceId ?? NONE} role=${integration.role} execution=${integration.executionStatus} integration=${integration.integrationStatus} recovery=${integration.recovery}`,
    );
  }
  lines.push(`journal.count: ${report.unresolvedJournal.length}`);
  for (const entry of report.unresolvedJournal) {
    lines.push(
      `journal: #${entry.id} ${entry.scope}/${entry.operation} state=${entry.state} recovery=${entry.recovery}`,
    );
  }

  const config = report.config;
  lines.push(
    `config.enabled: ${flag(config.enabled)}`,
    `config.rolePolicy.worker: ${config.rolePolicies.worker}`,
    `config.rolePolicy.verify: ${config.rolePolicies.verify}`,
    `config.rolePolicy.explore: ${config.rolePolicies.explore}`,
    `config.rolePolicy.unknown: ${config.rolePolicies.unknown}`,
    `config.strict: ${flag(config.strict)}`,
    `config.adapter: ${config.adapter}`,
    `config.layout.provisionalDir: ${config.layout.provisionalDir}`,
    `config.layout.identifiedDirSuffix: ${config.layout.identifiedDirSuffix}`,
    `config.layout.childRoot: ${config.layout.childRoot}`,
    `config.naming.provisionalBranchPrefix: ${config.naming.provisionalBranchPrefix}`,
    `config.naming.baseRef: ${config.naming.baseRef ?? NONE}`,
    `config.naming.renameBranchOnIdentify: ${flag(config.naming.renameBranchOnIdentify)}`,
    `config.relocation.deferred: ${flag(config.relocation.deferred)}`,
  );
  const allowlist = config.provisioning.allowlist;
  if (allowlist.length === 0) lines.push(`config.provisioning.allowlist: ${NONE}`);
  for (const glob of allowlist) lines.push(`config.provisioning.allowlist: ${glob}`);
  lines.push(`config.provisioning.nodeModules: ${config.provisioning.nodeModules}`);
  const hookNames = Object.keys(config.hooks).sort();
  lines.push(`config.hooks.count: ${hookNames.length}`);
  for (const name of hookNames) lines.push(`config.hook.${name}: ${config.hooks[name]}`);
  lines.push(
    `config.retention.keepChangesets: ${flag(config.retention.keepChangesets)}`,
    `config.retention.maxConcurrentChildren: ${config.retention.maxConcurrentChildren}`,
    `config.debug: ${flag(config.debug)}`,
    `unavailable.count: ${report.unavailable.length}`,
  );
  for (const entry of report.unavailable) {
    lines.push(`unavailable: ${entry.id}: ${entry.reason}`);
  }
  return lines;
}
