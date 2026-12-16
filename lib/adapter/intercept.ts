/**
 * Launch interception and batch planning (PRD sections 2 and 5).
 *
 * Interception is a pure rewrite of the launch arguments: it injects the prepared working
 * directory of each isolated writer, leaves a verifier and a launch that selects its own worktree
 * exactly as the model wrote it, preserves every unknown field and removes the internal correlation
 * field again. Only worker launches are managed: every other agent — verify, explore, review,
 * judge and unknown — is returned exactly as the model wrote it. A managed launch the adapter
 * cannot intercept is blocked in strict mode instead of being silently shared.
 */

import { MANAGED_ROLES, resolvePolicy } from "../roles/index.ts";
import {
  GENTLE_SHELL_RUN_TOOL,
  REPOSITORY_FIELD,
  unsupportedWriteCapablePaths,
  WORKSPACE_FIELD,
} from "./capabilities.ts";
import type {
  BatchPlanInput,
  InterceptInput,
  InterceptResult,
  LaunchArgs,
  LaunchDecision,
  LaunchPlan,
  PlannedAgent,
} from "./types.ts";
import { LAUNCH_PLAN_FIELD } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Every launch entry of one tool call, including the per-message batch shape. */
export function launchEntries(input: LaunchArgs | readonly LaunchArgs[]): readonly LaunchArgs[] {
  return Array.isArray(input) ? input : [input as LaunchArgs];
}

/** Read the prepared correlation of one launch entry, when the runtime attached one. */
export function readLaunchPlan(entry: LaunchArgs): LaunchPlan | null {
  const raw = entry[LAUNCH_PLAN_FIELD];
  if (!isRecord(raw)) return null;
  const delegationId = nonEmptyString(raw.delegationId);
  if (delegationId === null) return null;
  const attemptId = nonEmptyString(raw.attemptId);
  const workspaceId = nonEmptyString(raw.workspaceId);
  const parentWorkspaceId = nonEmptyString(raw.parentWorkspaceId);
  return {
    delegationId,
    workspaceId,
    ...(attemptId === null ? {} : { attemptId }),
    ...(parentWorkspaceId === null ? {} : { parentWorkspaceId }),
    ...(raw.nested === true ? { nested: true } : {}),
  };
}

/** Attach the prepared correlation of one launch entry. */
export function attachLaunchPlan(entry: LaunchArgs, plan: LaunchPlan): LaunchArgs {
  return { ...entry, [LAUNCH_PLAN_FIELD]: { ...plan } };
}

function withoutPlan(entry: LaunchArgs): LaunchArgs {
  if (!Object.hasOwn(entry, LAUNCH_PLAN_FIELD)) return entry;
  const { [LAUNCH_PLAN_FIELD]: _plan, ...rest } = entry;
  return rest;
}

/**
 * Plan one batch of launch entries: role, prepared workspace and inherited parent per agent.
 * A nested delegation inherits the immediate parent workspace and is never treated as the root.
 */
export function batchPlan(input: BatchPlanInput): PlannedAgent[] {
  return launchEntries(input.input).map((entry, agentIndex) => {
    const plan = readLaunchPlan(entry);
    const role = input.adapter.classify({ agent: entry.agent });
    // Only a managed role is prepared: a plan attached to an untouched agent never selects a
    // workspace.
    return {
      agentIndex,
      role,
      workspaceId: MANAGED_ROLES.includes(role) ? (plan?.workspaceId ?? null) : null,
      parentWorkspaceId: plan?.parentWorkspaceId ?? null,
      nested: plan?.nested === true,
      delegationId: plan?.delegationId ?? null,
    };
  });
}

interface EntryOutcome {
  input: LaunchArgs;
  decision: LaunchDecision;
  reason: string | null;
}

/** Refuse in strict mode, warn otherwise: an unisolated write is never silent. */
function refuseOrWarn(
  entry: LaunchArgs,
  config: InterceptInput["config"],
  reason: string,
): EntryOutcome {
  if (config.strict) {
    return {
      input: withoutPlan(entry),
      decision: "blocked",
      reason: `${reason}; strict mode blocks an unisolated write-capable launch`,
    };
  }
  return {
    input: withoutPlan(entry),
    decision: "allowed",
    reason: `${reason}; strict mode would block this launch`,
  };
}

/**
 * Role of one launch entry.
 *
 * Launch entries carry the agent metadata. A continuation entry carries no agent, so its role
 * comes from the delegation recorded for that native task id instead of from a name guess.
 */
function entryRole(entry: LaunchArgs, call: InterceptInput): PlannedAgent["role"] {
  if (entry.agent !== undefined) return call.adapter.classify({ agent: entry.agent });
  const plan = readLaunchPlan(entry);
  const taskId = nonEmptyString(entry.task_id);
  const delegation =
    plan !== null
      ? call.registry.delegations.get(plan.delegationId)
      : taskId === null
        ? null
        : call.registry.delegations.getByTaskId(taskId);
  return delegation?.role ?? "unknown";
}

function interceptEntry(entry: LaunchArgs, call: InterceptInput, index: number): EntryOutcome {
  const discovery = call.adapter.discovery;
  const tool = discovery.tools.find((bound) => bound.name === call.toolName);
  // Not a delegation launch this adapter binds: leave it exactly as it is.
  if (tool === undefined) return { input: entry, decision: "allowed", reason: null };

  // A launch that delegates to another project is outside this plugin. It is the first check:
  // nothing is injected, recorded, created or refused, whatever the role would write.
  if (nonEmptyString(entry[REPOSITORY_FIELD]) !== null) {
    return { input: withoutPlan(entry), decision: "allowed", reason: null };
  }
  // The runtime deliberately kept this entry as the model wrote it (a worktree outside this
  // clone): upstream restricts that field itself, so it is neither isolated nor refused here.
  if (call.preserved?.includes(index) === true) {
    return { input: withoutPlan(entry), decision: "allowed", reason: null };
  }

  const role = entryRole(entry, call);
  const policy = resolvePolicy(role, call.config);
  const paths = unsupportedWriteCapablePaths(discovery);
  const path = (id: string) => paths.find((candidate) => candidate.id === id) ?? null;

  // Only worker is managed: every other agent, verify included, is left exactly as the model
  // wrote it.
  if (policy === "untouched") {
    return { input: withoutPlan(entry), decision: "allowed", reason: null };
  }
  if (policy === "blocked") {
    return refuseOrWarn(entry, call.config, `role ${role} has no isolation policy`);
  }
  if (tool.workspaceField === null) {
    // A tool without a working-directory field (continuation) resumes the workspace that is
    // already correlated with the delegation, so there is nothing to inject or to refuse.
    return { input: withoutPlan(entry), decision: "allowed", reason: null };
  }
  if (discovery.capabilities.toolCallMutation !== "supported") {
    const unsupported = path(`${GENTLE_SHELL_RUN_TOOL}.${WORKSPACE_FIELD}`);
    return refuseOrWarn(
      entry,
      call.config,
      unsupported?.reason ?? `${WORKSPACE_FIELD} cannot be injected into ${call.toolName}`,
    );
  }

  const workspaceId = readLaunchPlan(entry)?.workspaceId ?? null;
  if (workspaceId === null) {
    return refuseOrWarn(entry, call.config, "no isolated workspace was prepared for this agent");
  }
  const workspace = call.registry.workspaces.get(workspaceId);
  if (workspace === null) {
    return refuseOrWarn(entry, call.config, `workspace ${workspaceId} is not registered`);
  }
  return {
    input: { ...withoutPlan(entry), [WORKSPACE_FIELD]: workspace.path },
    decision: "isolated",
    reason: null,
  };
}

/**
 * Intercept the launch arguments of one delegation call (or of every call issued from one
 * message). Never launches anything: the caller executes only an `allowed` or `isolated` result.
 */
export function interceptToolCall(call: InterceptInput): InterceptResult {
  const outcomes = launchEntries(call.input).map((entry, index) =>
    interceptEntry(entry, call, index),
  );
  const written = outcomes.map((outcome) => outcome.input);
  const input: InterceptResult["input"] = Array.isArray(call.input) ? written : (written[0] ?? {});
  const decision: LaunchDecision = outcomes.some((outcome) => outcome.decision === "blocked")
    ? "blocked"
    : outcomes.some((outcome) => outcome.decision === "isolated")
      ? "isolated"
      : "allowed";
  const reasons = [
    ...new Set(outcomes.map((outcome) => outcome.reason).filter((reason) => reason !== null)),
  ];
  return reasons.length === 0
    ? { input, decision }
    : { input, decision, reason: reasons.join("; ") };
}
