/**
 * Diagnostics (PRD section 12): a read-only report of what is wrong or waiting on a decision.
 * It covers the writer lease of the session's workspace, retained results awaiting a decision,
 * operations that never finished, and an explicit list of what is unavailable with its reason.
 * Configuration, the capability matrix and state paths are not reported: they say nothing about
 * a problem.
 *
 * The collector is pure and Pi-independent: the caller injects every slice (the adapter result,
 * the registry rows, the path probe), so the same function drives the status command and the
 * tests and performs no I/O of its own. Identifiers and statuses are reported; credentials,
 * file contents, journal payloads and hook commands never are.
 */

import {
  type DelegationCapabilities,
  type DiscoveryResult,
  REPOSITORY_FIELD,
  unsupportedWriteCapablePaths,
} from "../adapter/index.ts";
import type { WorkspaceConfig } from "../config.ts";
import type { JournalState } from "../registry/index.ts";
import type {
  AgentRole,
  DelegationRecord,
  JournalEntry,
  LeaseRecord,
  RepositoryRecord,
  WorkspaceRecord,
} from "../types.ts";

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
  workspace_create: "confirm or clean up the interrupted workspace creation",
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
  pending:
    "decide with workspace_reconcile: inspect the retained changeset, then integrate or discard it",
  integrating: "recover the interrupted integration before any other publication",
  conflict: "resolve the conflicting paths, then retry or discard the changeset",
  failed: "inspect the recorded failure, then retry or discard the changeset",
};

/** Adapter information the report reads. `discovery` is null until discovery has run. */
export interface DiagnosticsAdapter {
  discovery: DiscoveryResult | null;
}

/** The conversation this report belongs to. */
export interface DiagnosticsSession {
  id: string;
  /** Workspace the registry associates with this conversation, or null when unbound. */
  workspaceId: string | null;
}

/** Everything the report reads. Every slice is a value: the collector performs no I/O. */
export interface DiagnosticsDeps {
  config: WorkspaceConfig;
  adapter: DiagnosticsAdapter;
  /** Repository the session belongs to, or null when none was resolved. */
  repository: RepositoryRecord | null;
  session: DiagnosticsSession | null;
  /** Known workspaces of the repository. */
  workspaces: readonly WorkspaceRecord[];
  /** Writer lease of the session's workspace, whoever holds it. */
  lease: LeaseRecord | null;
  /** Delegations recorded for the repository. */
  delegations: readonly DelegationRecord[];
  /** Journal entries recorded for the repository, finished or not. */
  journal: readonly JournalEntry[];
  /** Path existence probe; defaults to reporting every recorded path as absent. */
  pathExists?: (path: string) => boolean;
}

/** How the session relates to a workspace. `missing` is a recovery case, never a fallback. */
export type SessionMapping = "bound" | "missing" | "unbound" | "none";

export interface DiagnosticsLease {
  generation: number;
  ownerSessionId: string;
  ownerPid: number;
}

export interface DiagnosticsPendingIntegration {
  delegationId: string;
  role: AgentRole;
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

export interface DiagnosticsUnavailable {
  id: string;
  reason: string;
}

export interface DiagnosticsReport {
  sessionId: string | null;
  mapping: SessionMapping;
  /** Lease of the bound workspace; null when none is held or the session is not bound. */
  lease: DiagnosticsLease | null;
  pendingIntegrations: DiagnosticsPendingIntegration[];
  unresolvedJournal: DiagnosticsJournalRecord[];
  unavailable: DiagnosticsUnavailable[];
}

/** A workspace is usable only while it is neither archived nor already gone. */
function isUsable(workspace: WorkspaceRecord): boolean {
  return workspace.lifecycle !== "archived" && workspace.lifecycle !== "missing";
}

/** How the session relates to its workspace, with that workspace when there is one. */
function workspaceMapping(
  deps: DiagnosticsDeps,
): { mapping: SessionMapping; workspace: WorkspaceRecord | null; pathExists: boolean } | null {
  if (deps.session === null) return null;
  const associated =
    deps.session.workspaceId === null
      ? null
      : (deps.workspaces.find((workspace) => workspace.id === deps.session?.workspaceId) ?? null);
  if (associated === null) return { mapping: "unbound", workspace: null, pathExists: false };
  const pathExists = (deps.pathExists ?? (() => false))(associated.path);
  return {
    mapping: isUsable(associated) && pathExists ? "bound" : "missing",
    workspace: associated,
    pathExists,
  };
}

/** Why the bound workspace is unusable; the reasons mirror the classification order. */
function unusableReasons(workspace: WorkspaceRecord, pathExists: boolean): string {
  const reasons: string[] = [];
  if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
    reasons.push(`the registry lifecycle is ${workspace.lifecycle}`);
  }
  if (!pathExists) reasons.push("its directory no longer exists");
  if (reasons.length === 0) reasons.push("its recording is incomplete");
  const detail = reasons.join("; ");
  return `the workspace recorded for this conversation is unusable (${detail}); writes stay blocked until it is restored`;
}

function unavailableCapabilities(
  deps: DiagnosticsDeps,
  mapping: ReturnType<typeof workspaceMapping>,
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
      // A separate `repository_root` is how the launch tool delegates to another project: a fact
      // about the tool that is always true, not something gone wrong.
      if (path.id.endsWith(`.${REPOSITORY_FIELD}`)) continue;
      unavailable.push({ id: path.id, reason: path.reason });
    }
  }

  if (mapping !== null && mapping.mapping === "missing" && mapping.workspace !== null) {
    unavailable.push({
      id: "workspace-writes",
      reason: unusableReasons(mapping.workspace, mapping.pathExists),
    });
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
 * Build the report from injected state. Nothing here reads the filesystem, the registry or the
 * environment: the caller decides what is visible.
 */
export function collectDiagnostics(deps: DiagnosticsDeps): DiagnosticsReport {
  const mapping = workspaceMapping(deps);
  const pendingIntegrations = deps.delegations.flatMap((delegation) => {
    const recovery = INTEGRATION_RECOVERY[delegation.integrationStatus];
    if (recovery === undefined) return [];
    return [
      {
        delegationId: delegation.id,
        role: delegation.role,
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
  const lease =
    mapping !== null &&
    mapping.mapping === "bound" &&
    mapping.workspace !== null &&
    deps.lease !== null &&
    deps.lease.workspaceId === mapping.workspace.id
      ? {
          generation: deps.lease.generation,
          ownerSessionId: deps.lease.ownerSessionId,
          ownerPid: deps.lease.ownerPid,
        }
      : null;

  return {
    sessionId: deps.session?.id ?? null,
    mapping: mapping?.mapping ?? "none",
    lease,
    pendingIntegrations,
    unresolvedJournal,
    unavailable: unavailableCapabilities(deps, mapping),
  };
}

/**
 * Render the report as short lines: the lease of a bound workspace, then a section only for what
 * has entries, then the problems (or that there are none).
 */
export function renderDiagnostics(report: DiagnosticsReport): string[] {
  const lines: string[] = [];
  if (report.mapping === "bound") {
    const lease = report.lease;
    lines.push(
      lease === null
        ? "writer lease: not held"
        : lease.ownerSessionId === report.sessionId
          ? `writer lease: held by this session (generation ${lease.generation})`
          : `writer lease: held by session ${lease.ownerSessionId} (pid ${lease.ownerPid})`,
    );
  }
  if (report.pendingIntegrations.length > 0) {
    lines.push(`pending integrations: ${report.pendingIntegrations.length}`);
    for (const entry of report.pendingIntegrations) {
      lines.push(
        `  ${entry.delegationId} (${entry.role}, ${entry.integrationStatus}): ${entry.recovery}`,
      );
    }
  }
  if (report.unresolvedJournal.length > 0) {
    lines.push(`unfinished operations: ${report.unresolvedJournal.length}`);
    for (const entry of report.unresolvedJournal) {
      lines.push(`  #${entry.id} ${entry.scope}/${entry.operation}: ${entry.recovery}`);
    }
  }
  if (report.unavailable.length === 0) {
    lines.push("problems: none");
  } else {
    lines.push("problems:");
    for (const entry of report.unavailable) lines.push(`  ${entry.id}: ${entry.reason}`);
  }
  return lines;
}
