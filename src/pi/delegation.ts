/**
 * Delegation interception and completion correlation (PRD sections 5 and 8).
 *
 * Every launch entry gets its own prepared child workspace through the adapter, and the launch
 * arguments are rewritten in place (Pi honours `event.input` mutation). The child is born from the
 * worktree its launch names in `workspace_root`, or from the session's worktree when it names
 * none, so the integration target is always the worktree the child was born from. A launch that
 * selects another project (`repository_root`) is left exactly as the model wrote it. A write-capable
 * launch that cannot be isolated is blocked in strict mode. Results are correlated by native task
 * id; execution status and integration status are recorded and reported separately, and integration
 * is never claimed before durable application.
 */

import {
  attachLaunchPlan,
  type DelegationToolDescriptor,
  GENTLE_SHELL_CONTINUE_TOOL,
  GENTLE_SHELL_RUN_TOOL,
  interceptToolCall,
  type LaunchArgs,
  REPOSITORY_FIELD,
  WORKSPACE_FIELD,
} from "../core/adapter/index.ts";
import { resolveDelegationParent } from "../core/lifecycle/index.ts";
import type { ExecutionStatus } from "../core/registry/index.ts";
import { type AdapterCapabilities, resolvePolicy } from "../core/roles/index.ts";
import type { AgentRole, IntegrationStatus, WorkspaceRecord } from "../core/types.ts";
import type { PiNotice, PiToolCallResult } from "./api.ts";
import type { RuntimeState } from "./runtime.ts";

export interface DelegationToolLike {
  name: string;
  parameters?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parameterNames(parameters: unknown): string[] {
  if (!isRecord(parameters)) return [];
  const properties = parameters.properties;
  if (!isRecord(properties)) return [];
  return Object.keys(properties);
}

/** Describe installed tools for adapter discovery; nothing is inferred from tool names. */
export function delegationToolDescriptors(
  tools: readonly DelegationToolLike[],
): DelegationToolDescriptor[] {
  return tools
    .filter((tool) => isDelegationTool(tool.name))
    .map((tool) => ({ name: tool.name, parameters: parameterNames(tool.parameters) }));
}

export function isDelegationTool(toolName: string): boolean {
  return toolName === GENTLE_SHELL_RUN_TOOL || toolName === GENTLE_SHELL_CONTINUE_TOOL;
}

function launchEntries(input: unknown): LaunchArgs[] | null {
  if (Array.isArray(input)) {
    return input.every(isRecord) ? (input as LaunchArgs[]) : null;
  }
  return isRecord(input) ? [input] : null;
}

function writeCapable(
  role: AgentRole,
  capabilities: { write?: boolean; testSideEffects?: boolean },
) {
  return (
    capabilities.write === true ||
    capabilities.testSideEffects === true ||
    role === "worker" ||
    role === "verify"
  );
}

/**
 * Apply a rewritten launch input to the event's own value in place.
 *
 * Pi copies `event.input` mutations into the executed tool, so the object identity is kept:
 * changed keys are assigned, keys the adapter removed (the internal plan field) are deleted, and
 * a same-message batch array is rewritten element by element.
 */
export function applyLaunchInput(target: unknown, next: LaunchArgs | readonly LaunchArgs[]): void {
  if (Array.isArray(next)) {
    if (!Array.isArray(target)) return;
    target.length = 0;
    target.push(...next);
    return;
  }
  if (!isRecord(target)) return;
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(next, key)) delete target[key];
  }
  for (const [key, value] of Object.entries(next)) target[key] = value;
}

export interface DelegationCallInput {
  state: RuntimeState;
  toolName: string;
  toolInput: unknown;
  /** Report a degraded decision (non-strict mode) without blocking the launch. */
  report?: (notice: PiNotice) => void;
}

export const NO_MANAGED_WORKSPACE_REASON =
  "pi-workspaces blocked this delegation launch: no managed workspace is bound to this session, so a write-capable agent would run unisolated. Start Pi with the pi-workspaces launcher, or create a workspace with /workspace-new.";

export const NO_WRITER_LEASE_REASON =
  "pi-workspaces blocked this delegation launch: this session does not hold the writer lease of its workspace (another writer may own it). Run /workspace-status before delegating.";

export const INACTIVE_ADAPTER_REASON =
  "pi-workspaces blocked this delegation launch: the delegation adapter could not be discovered, so strict mode refuses a launch that may write.";

/** Why a launch that names the protected primary checkout creates nothing. */
export function primaryCheckoutRefusal(path: string): string {
  return `pi-workspaces refused this delegation launch: its ${WORKSPACE_FIELD} names the protected primary checkout (${path}), and a child born from it would integrate into that checkout, so nothing was created.`;
}

/** What one launch entry gets: nothing, a parent to be isolated from, or a refusal. */
type EntryDecision =
  | { kind: "untouched" }
  | { kind: "preserved" }
  | { kind: "refused"; reason: string }
  | { kind: "failClosed" }
  | {
      kind: "prepare";
      parent: WorkspaceRecord;
      role: AgentRole;
      capabilities: AdapterCapabilities;
    };

interface DecideEntryInput {
  state: RuntimeState;
  toolName: string;
  entry: LaunchArgs;
  sessionParent: WorkspaceRecord | null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Decide one launch entry, in the order the launch fields are resolved: another project first,
 * then read-only roles, then the worktree the launch names, then the session's own worktree.
 * Nothing is created here.
 */
async function decideEntry(input: DecideEntryInput): Promise<EntryDecision> {
  const { state, entry, sessionParent } = input;
  const registry = state.registry;
  if (registry === null) return { kind: "untouched" };
  // Another project is outside this plugin: no delegation, no worktree, no refusal, no notice.
  if (nonEmptyString(entry[REPOSITORY_FIELD]) !== null) return { kind: "untouched" };
  // A continuation carries no agent and resumes the workspace recorded for its task id.
  if (input.toolName !== GENTLE_SHELL_RUN_TOOL || entry.agent === undefined) {
    return { kind: "untouched" };
  }

  const role = state.adapter.classify({ agent: entry.agent });
  const capabilities = state.adapter.capabilitiesFor({ agent: entry.agent });
  const policy = resolvePolicy(role, capabilities, state.config);

  // Read-only exploration keeps the parent workspace and its original restrictions.
  if (policy === "parent_readonly") {
    return sessionParent === null
      ? { kind: "untouched" }
      : { kind: "prepare", parent: sessionParent, role, capabilities };
  }
  // A role this configuration refuses never registers a worktree, whatever the launch names.
  if (policy === "blocked") {
    if (sessionParent !== null) {
      return { kind: "prepare", parent: sessionParent, role, capabilities };
    }
    return writeCapable(role, capabilities) ? { kind: "failClosed" } : { kind: "untouched" };
  }

  const workspaceRoot = nonEmptyString(entry[WORKSPACE_FIELD]);
  if (workspaceRoot !== null) {
    const repositoryId = state.repository?.id ?? sessionParent?.repositoryId ?? null;
    if (repositoryId === null) {
      // Without a repository the field cannot be resolved; upstream validates it instead.
      return { kind: "preserved" };
    }
    const resolved = await resolveDelegationParent({
      registry,
      config: state.config,
      lockDir: state.stateDir,
      repositoryId,
      sessionWorkspaceId: sessionParent?.id ?? null,
      workspaceRoot,
    });
    switch (resolved.kind) {
      case "workspace":
        return { kind: "prepare", parent: resolved.workspace, role, capabilities };
      case "primary":
        return { kind: "refused", reason: primaryCheckoutRefusal(resolved.path) };
      case "foreign":
        // Not a worktree of this clone: upstream restricts the field itself and rejects it.
        return { kind: "preserved" };
      case "unbound":
        return { kind: "untouched" };
    }
  }

  // No launch field: the session's own worktree is the parent of the child.
  if (sessionParent === null) {
    return writeCapable(role, capabilities) ? { kind: "failClosed" } : { kind: "untouched" };
  }
  return { kind: "prepare", parent: sessionParent, role, capabilities };
}

/**
 * Prepare and intercept one delegation tool call.
 *
 * Returns a block result when the call must not execute; otherwise the event's input has been
 * rewritten in place and the result is null. Every entry is decided before anything is created, so
 * a refused launch leaves no worktree, lease or delegation behind.
 */
export async function interceptDelegation(
  input: DelegationCallInput,
): Promise<PiToolCallResult | null> {
  const { state, toolName } = input;
  if (!state.config.enabled) return null;
  if (!isDelegationTool(toolName)) return null;

  const entries = launchEntries(input.toolInput);
  if (entries === null) return null;
  const registry = state.registry;
  const adapter = state.adapter;

  if (!adapter.discovery.present) {
    if (state.config.strict && toolName === GENTLE_SHELL_RUN_TOOL) {
      return { block: true, reason: INACTIVE_ADAPTER_REASON };
    }
    return null;
  }
  if (registry === null) return null;

  const sessionParent = state.binding.kind === "managed" ? state.binding.workspace : null;
  if (sessionParent !== null && state.lease === null) {
    return { block: true, reason: NO_WRITER_LEASE_REASON };
  }

  // Decide every entry first: a refused or failing entry creates nothing at all.
  const decisions: Array<{ entry: LaunchArgs; decision: EntryDecision }> = [];
  for (const entry of entries) {
    decisions.push({
      entry,
      decision: await decideEntry({ state, toolName, entry, sessionParent }),
    });
  }

  if (decisions.some(({ decision }) => decision.kind === "failClosed")) {
    return { block: true, reason: NO_MANAGED_WORKSPACE_REASON };
  }

  const refusals: string[] = [];
  const preserved: number[] = [];
  decisions.forEach(({ decision }, index) => {
    if (decision.kind === "preserved") preserved.push(index);
    if (decision.kind === "refused") {
      // Non-strict mode runs the launch as the model wrote it, but the refusal stays visible.
      refusals.push(decision.reason);
      preserved.push(index);
    }
  });
  if (refusals.length > 0 && state.config.strict) {
    return { block: true, reason: refusals.join("; ") };
  }

  const prepareReasons: string[] = [];
  const preparedEntries: LaunchArgs[] = [];
  for (const { entry, decision } of decisions) {
    if (decision.kind !== "prepare") {
      preparedEntries.push(entry);
      continue;
    }
    const delegation = registry.delegations.create({
      role: decision.role,
      parentWorkspaceId: decision.parent.id,
    });
    let preparedEntry = entry;
    try {
      const prepared = await adapter.prepare({
        registry,
        config: state.config,
        lockDir: state.stateDir,
        parentWorkspaceId: decision.parent.id,
        role: decision.role,
        delegationId: delegation.id,
        capabilities: decision.capabilities,
      });
      if (prepared.decision === "blocked") {
        prepareReasons.push(
          prepared.reason ?? `no isolated workspace was prepared for role ${decision.role}`,
        );
      } else if (prepared.workspaceId !== null) {
        preparedEntry = attachLaunchPlan(entry, {
          delegationId: delegation.id,
          workspaceId: prepared.workspaceId,
          parentWorkspaceId: decision.parent.id,
          ...(decision.parent.kind === "root" ? {} : { nested: true }),
        });
      }
    } catch (error) {
      prepareReasons.push(error instanceof Error ? error.message : String(error));
    }
    preparedEntries.push(preparedEntry);
  }

  const preparedInput: LaunchArgs | LaunchArgs[] = Array.isArray(input.toolInput)
    ? preparedEntries
    : (preparedEntries[0] ?? {});
  const result = interceptToolCall({
    toolName,
    input: preparedInput,
    adapter,
    registry,
    config: state.config,
    ...(preserved.length === 0 ? {} : { preserved }),
  });
  const reasons = [result.reason, ...prepareReasons, ...refusals].filter(
    (reason): reason is string => typeof reason === "string" && reason !== "",
  );
  if (result.decision !== "blocked") {
    applyLaunchInput(input.toolInput, result.input);
    // Non-strict mode lets the launch run but never silently: the degraded decision is reported.
    if (reasons.length > 0) {
      input.report?.({ kind: "warning", message: `pi-workspaces: ${reasons.join("; ")}` });
    }
    return null;
  }
  return {
    block: true,
    reason: reasons.length === 0 ? INACTIVE_ADAPTER_REASON : reasons.join("; "),
  };
}

export interface CompletionInput {
  state: RuntimeState;
  toolName: string;
  result: { details?: unknown; content?: unknown; isError: boolean };
}

const INTEGRATION_EXPLANATIONS: Readonly<Record<IntegrationStatus, string>> = {
  not_applicable: "No isolated changes are integrated for this result.",
  pending:
    "The changes stay in the child workspace and are not merged yet; reconciliation applies them at a safe parent boundary.",
  integrating: "Reconciliation is applying the changes now; they are not merged yet.",
  merged: "The changes were durably applied to the parent workspace.",
  conflict:
    "Conflicts were reported and the child workspace was retained. Re-read the affected files after resolution.",
  failed: "Integration failed; the child workspace was retained for recovery.",
  discarded: "The recorded changes were discarded.",
};

/** Publish pending integration once for a successful isolated execution. */
function publishPending(
  state: RuntimeState,
  delegationId: string,
  childWorkspaceId: string | null,
): IntegrationStatus {
  const registry = state.registry;
  if (registry === null) return "not_applicable";
  const delegation = registry.delegations.get(delegationId);
  if (delegation === null) return "not_applicable";
  if (delegation.executionStatus !== "succeeded") return delegation.integrationStatus;
  if (childWorkspaceId === null) return delegation.integrationStatus;
  if (delegation.integrationStatus !== "not_applicable") return delegation.integrationStatus;
  const snapshot =
    registry.snapshots.latestForWorkspace(childWorkspaceId) ??
    (delegation.baseSnapshotId === null ? null : registry.snapshots.get(delegation.baseSnapshotId));
  const published = state.adapter.publishIntegration({
    registry,
    delegationId,
    status: "pending",
    sourceRevision: snapshot?.commitHash ?? null,
    targetRevision: null,
  });
  return published.delegation.integrationStatus;
}

/**
 * Correlate one native delegation result and surface integration status.
 *
 * Returns the notice to deliver, or null when the result is not correlated or was already
 * reported. `integration=merged` is only ever reported by reading the durable record.
 */
export function correlateCompletion(input: CompletionInput): PiNotice | null {
  const state = input.state;
  if (!state.config.enabled) return null;
  const registry = state.registry;
  if (registry === null) return null;
  if (!isDelegationTool(input.toolName)) return null;

  const observation = state.adapter.observe({
    registry,
    result: {
      toolName: input.toolName,
      details: input.result.details,
      content: input.result.content,
      isError: input.result.isError,
    },
  });
  if (observation.delegationId === null) return null;
  const delegation = registry.delegations.get(observation.delegationId);
  if (delegation === null) return null;

  const integration = publishPending(state, delegation.id, delegation.childWorkspaceId);
  const execution = delegation.executionStatus;
  const key = `${delegation.id}:${execution}:${integration}`;
  if (state.completed.has(key)) return null;
  state.completed.add(key);

  const task = observation.taskId ?? delegation.taskId ?? delegation.id;
  return {
    kind: "info",
    message: `pi-workspaces: subagent result ${task} execution=${execution}; integration=${integration}. ${INTEGRATION_EXPLANATIONS[integration]}${integrationParagraph(execution)}`,
  };
}

function integrationParagraph(execution: ExecutionStatus): string {
  if (execution === "failed" || execution === "cancelled") {
    return ` The delegation did not complete (${execution}); nothing is published from it.`;
  }
  return "";
}
