/**
 * Gentle Shell delegation adapter (PRD section 5).
 *
 * Classification is deterministic and metadata-driven: the pinned agent table and the role tokens
 * the adapter declares classify a launch, never a substring of its name. The plugin manages only
 * worker launches: a worker gets one independent child workspace, and every other agent — verify,
 * explore, review, judge and unknown — is left exactly as the model wrote it.
 */

import { createChildWorkspace, type LifecycleContext } from "../lifecycle/index.ts";
import type { ExecutionStatus } from "../registry/index.ts";
import {
  type AdapterCapabilities,
  type AdapterRoleMetadata,
  classifyRole,
  isWorkerAgentName,
  resolvePolicy,
} from "../roles/index.ts";
import type { AgentRole } from "../types.ts";
import { GENTLE_SHELL_AGENTS } from "./agents.ts";
import {
  advertiseIsolation,
  GENTLE_SHELL_CONTINUE_TOOL,
  GENTLE_SHELL_RUN_TOOL,
  GENTLE_SHELL_TARGET_VERSION,
  MODE_FIELD,
  undiscoveredCapabilities,
  WORKSPACE_FIELD,
} from "./capabilities.ts";
import { continuationNotice, continuationPlan } from "./continuation.ts";
import type {
  AgentMetadataMap,
  BoundTool,
  CancelInput,
  CancelOutcome,
  ClassifyArgs,
  ContinuationPlan,
  ContinueInput,
  DelegationAdapter,
  DelegationCapabilities,
  DelegationToolDescriptor,
  DiscoveryResult,
  IntegrationPublication,
  NativeDelegationResult,
  Observation,
  ObserveInput,
  PreparedLaunch,
  PrepareLaunch,
  PublishIntegrationInput,
  ResolvedAgent,
} from "./types.ts";

/** Native task status to execution status; unknown values are never guessed. */
const EXECUTION_STATUSES: Readonly<Record<string, ExecutionStatus>> = {
  queued: "queued",
  running: "running",
  waiting: "running",
  completed: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
  timed_out: "failed",
};

/** Execution statuses a late cancellation never overwrites. */
const FINISHED: readonly ExecutionStatus[] = ["succeeded", "failed", "cancelled"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstString(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

function readCapabilities(value: unknown): AdapterCapabilities {
  if (!isRecord(value)) return {};
  const capabilities: AdapterCapabilities = {};
  if (value.write === true) capabilities.write = true;
  if (value.testSideEffects === true) capabilities.testSideEffects = true;
  if (value.readOnlyEnforced === true) capabilities.readOnlyEnforced = true;
  return capabilities;
}

/**
 * Resolve the agent of one delegation call from declared metadata.
 *
 * Declared metadata wins. Without metadata, an exact declared role token is used first; an
 * otherwise undeclared agent whose name contains `worker` (for example `frontend-worker` across
 * harnesses) is a write-capable worker. Verify, explore, review and judge names stay untouched.
 */
export function resolveAgent(args: ClassifyArgs, declared: AgentMetadataMap = {}): ResolvedAgent {
  const agents: AgentMetadataMap = args.agents ?? declared;
  const target = args.agent;

  if (typeof target === "string") {
    const name = target.trim();
    if (name === "") return { name: null, role: "unknown", capabilities: {} };
    const meta: AdapterRoleMetadata | undefined = Object.hasOwn(agents, name)
      ? agents[name]
      : undefined;
    const declaredCapabilities = meta === undefined ? {} : readCapabilities(meta.capabilities);
    if (meta !== undefined) {
      const role = classifyRole(meta, args.capabilityMap);
      if (role !== "unknown") {
        return { name, role, capabilities: declaredCapabilities };
      }
    }
    // An exact declared role token is metadata, not a name substring.
    const tokenRole = classifyRole({ role: name }, args.capabilityMap);
    if (tokenRole !== "unknown") {
      return { name, role: tokenRole, capabilities: declaredCapabilities };
    }
    if (isWorkerAgentName(name)) {
      return {
        name,
        role: "worker",
        capabilities: { ...declaredCapabilities, write: true },
      };
    }
    return { name, role: "unknown", capabilities: declaredCapabilities };
  }

  if (isRecord(target)) {
    const meta: AdapterRoleMetadata = {};
    if (typeof target.role === "string") meta.role = target.role;
    const capabilities = readCapabilities(target.capabilities);
    if (Object.keys(capabilities).length > 0) meta.capabilities = capabilities;
    return {
      name: firstString(target.name),
      role: classifyRole(meta, args.capabilityMap),
      capabilities,
    };
  }

  return { name: null, role: "unknown", capabilities: {} };
}

/** Probe the installed delegation tools and derive the capability verdicts. */
function discoverTools(tools: readonly DelegationToolDescriptor[]): DiscoveryResult {
  const bound: BoundTool[] = [];
  const agents: Record<string, AdapterRoleMetadata> = {};
  for (const tool of tools) {
    if (tool.name !== GENTLE_SHELL_RUN_TOOL && tool.name !== GENTLE_SHELL_CONTINUE_TOOL) continue;
    const parameters = tool.parameters ?? [];
    bound.push({
      name: tool.name,
      parameters: [...parameters],
      workspaceField: parameters.includes(WORKSPACE_FIELD) ? WORKSPACE_FIELD : null,
    });
    for (const [name, meta] of Object.entries(tool.agents ?? {})) agents[name] = meta;
  }

  const run = bound.find((tool) => tool.name === GENTLE_SHELL_RUN_TOOL) ?? null;
  // The working directory is only injectable when the installed schema declares the field.
  const launched = run !== null && run.workspaceField === WORKSPACE_FIELD;
  const capabilities: DelegationCapabilities = {
    toolCallMutation: launched ? "supported" : "unsupported",
    backgroundMode: (run?.parameters.includes(MODE_FIELD) ?? false) ? "supported" : "unsupported",
    nestedDelegation: launched ? "supported" : "unsupported",
    continuation: bound.some((tool) => tool.name === GENTLE_SHELL_CONTINUE_TOOL)
      ? "supported"
      : "unsupported",
    // Every delegation call issued from one message is intercepted on its own.
    batchLaunch: launched ? "supported" : "unsupported",
    // No supported pre-delivery hook exists, so integration state travels in its own message.
    completionHook: "unsupported",
  };
  return { present: run !== null, capabilities, tools: bound, agents };
}

/** Extract only the lifecycle fields, keeping optional properties exact. */
function lifecycleContext(context: LifecycleContext): LifecycleContext {
  return {
    registry: context.registry,
    config: context.config,
    ...(context.lockDir === undefined ? {} : { lockDir: context.lockDir }),
    ...(context.clock === undefined ? {} : { clock: context.clock }),
    ...(context.git === undefined ? {} : { git: context.git }),
  };
}

/** A write-capable launch the adapter cannot isolate: blocked in strict mode, warned otherwise. */
function unisolated(
  launch: PrepareLaunch,
  policy: PreparedLaunch["policy"],
  reason: string,
): PreparedLaunch {
  if (launch.config.strict) {
    return {
      role: launch.role,
      policy,
      decision: "blocked",
      workspaceId: null,
      workspaceRoot: null,
      reason: `${reason}; strict mode refuses an unisolated write-capable launch`,
    };
  }
  return {
    role: launch.role,
    policy,
    decision: "parent",
    workspaceId: launch.parentWorkspaceId,
    workspaceRoot: null,
    reason: `${reason}; the agent runs in the parent workspace without isolation`,
  };
}

/** Native task id and status carried by a delegation result, whatever its documented envelope. */
export function nativeDelegationFields(result: NativeDelegationResult): {
  taskId: string | null;
  status: string | null;
  mode: string | null;
} {
  const details = isRecord(result.details) ? result.details : {};
  const fromDetails = isRecord(details.gentleAgents) ? details.gentleAgents : {};
  const fromRoot = isRecord(result.gentleAgents) ? result.gentleAgents : {};
  return {
    taskId: firstString(
      fromDetails.taskId,
      fromDetails.task_id,
      fromRoot.taskId,
      fromRoot.task_id,
      details.taskId,
      details.task_id,
      result.taskId,
      result.task_id,
    ),
    status: firstString(fromDetails.status, fromRoot.status, details.status, result.status),
    mode: firstString(fromDetails.mode, fromRoot.mode, details.mode, result.mode),
  };
}

/** Native task id of a delegation result, or null when the result carries none. */
export function nativeDelegationTaskId(result: NativeDelegationResult): string | null {
  return nativeDelegationFields(result).taskId;
}

/** Effective mode of a delegation result, or null when it carries none. */
export function nativeDelegationMode(result: NativeDelegationResult): string | null {
  return nativeDelegationFields(result).mode;
}

/** The pinned agents, overlaid with the metadata the installed tools declare. */
function declaredAgents(discovery: DiscoveryResult): AgentMetadataMap {
  return { ...GENTLE_SHELL_AGENTS, ...discovery.agents };
}

/** Create the Gentle Shell adapter; each instance keeps its own discovery result. */
export function createGentleShellAdapter(): DelegationAdapter {
  let discovery: DiscoveryResult = {
    present: false,
    capabilities: undiscoveredCapabilities(),
    tools: [],
    agents: {},
  };

  return {
    name: "gentle-shell",
    version: GENTLE_SHELL_TARGET_VERSION,
    get discovery(): DiscoveryResult {
      return discovery;
    },
    discover(tools: readonly DelegationToolDescriptor[]): DiscoveryResult {
      discovery = discoverTools(tools);
      return discovery;
    },
    classify(args: ClassifyArgs): AgentRole {
      return resolveAgent(args, declaredAgents(discovery)).role;
    },
    capabilitiesFor(args: ClassifyArgs): AdapterCapabilities {
      return resolveAgent(args, declaredAgents(discovery)).capabilities;
    },
    async prepare(launch: PrepareLaunch): Promise<PreparedLaunch> {
      const policy = resolvePolicy(launch.role, launch.config);
      if (policy === "untouched") {
        // Only worker is managed: this agent is left exactly as the model wrote it.
        return {
          role: launch.role,
          policy,
          decision: "parent",
          workspaceId: launch.parentWorkspaceId,
          workspaceRoot: null,
          reason: null,
        };
      }
      if (policy === "blocked") {
        return {
          role: launch.role,
          policy,
          decision: "blocked",
          workspaceId: null,
          workspaceRoot: null,
          reason: `role ${launch.role} has no isolation policy for this delegation`,
        };
      }
      // A managed worker gets its own isolated child worktree.
      if (!advertiseIsolation(discovery.capabilities)) {
        return unisolated(
          launch,
          policy,
          "the installed delegation tool cannot be intercepted safely",
        );
      }
      const child = await createChildWorkspace({
        ...lifecycleContext(launch),
        parentWorkspaceId: launch.parentWorkspaceId,
        role: launch.role,
        delegationId: launch.delegationId,
      });
      if (child === null) {
        return unisolated(launch, policy, "workspace preparation returned no child workspace");
      }
      return {
        role: launch.role,
        policy,
        decision: "isolated",
        workspaceId: child.id,
        workspaceRoot: child.path,
        reason: null,
      };
    },
    observe(input: ObserveInput): Observation {
      const { taskId, status } = nativeDelegationFields(input.result);
      let delegation =
        input.delegationId === undefined || input.delegationId === null
          ? null
          : input.registry.delegations.get(input.delegationId);
      if (delegation === null && taskId !== null) {
        delegation = input.registry.delegations.getByTaskId(taskId);
      }
      const observed = status === null ? null : (EXECUTION_STATUSES[status] ?? null);
      if (delegation === null) {
        return {
          delegationId: null,
          attemptId: null,
          taskId,
          correlated: false,
          executionStatus: observed,
          integrationStatus: null,
        };
      }

      const executed =
        observed !== null && observed !== delegation.executionStatus
          ? input.registry.delegations.setExecutionStatus(delegation.id, observed)
          : delegation;
      // Integration state is read back, never derived: completion is not integration.
      return {
        delegationId: executed.id,
        attemptId: executed.attemptId,
        taskId,
        correlated: taskId !== null && executed.taskId === taskId,
        executionStatus: executed.executionStatus,
        integrationStatus: executed.integrationStatus,
      };
    },
    cancel(input: CancelInput): CancelOutcome {
      const delegation = input.registry.delegations.getByTaskId(input.taskId);
      if (delegation === null) {
        return { delegation: null, executionStatus: null, integrationStatus: null };
      }
      if (FINISHED.includes(delegation.executionStatus)) {
        return {
          delegation,
          executionStatus: delegation.executionStatus,
          integrationStatus: delegation.integrationStatus,
        };
      }
      const cancelled = input.registry.delegations.setExecutionStatus(delegation.id, "cancelled");
      return {
        delegation: cancelled,
        executionStatus: cancelled.executionStatus,
        integrationStatus: cancelled.integrationStatus,
      };
    },
    async continue(input: ContinueInput): Promise<ContinuationPlan> {
      const plan = continuationPlan({
        registry: input.registry,
        delegationId: input.delegationId,
        ...(input.priorIntegration === undefined
          ? {}
          : { priorIntegration: input.priorIntegration }),
      });
      if (plan.action !== "recreate" || plan.role === null || plan.parentWorkspaceId === null) {
        return plan;
      }
      // Only a worker recreates an isolated child; a verifier never owns one.
      if (plan.role !== "worker") return plan;
      // A fresh attempt in a fresh child workspace: the old paths are reported as stale.
      const child = await createChildWorkspace({
        ...lifecycleContext(input),
        parentWorkspaceId: plan.parentWorkspaceId,
        role: plan.role,
        delegationId: input.delegationId,
      });
      if (child === null) return plan;
      return {
        ...plan,
        workspaceId: child.id,
        workspaceRoot: child.path,
        notice: continuationNotice("recreate", child.path),
      };
    },
    publishIntegration(input: PublishIntegrationInput): IntegrationPublication {
      const delegation = input.registry.delegations.get(input.delegationId);
      if (delegation === null) throw new Error(`delegation not found: ${input.delegationId}`);
      const integration = input.registry.integrations.create({
        workspaceId: delegation.childWorkspaceId ?? delegation.parentWorkspaceId,
        delegationId: delegation.id,
        status: input.status,
        ...(input.sourceRevision === undefined ? {} : { sourceRevision: input.sourceRevision }),
        ...(input.targetRevision === undefined ? {} : { targetRevision: input.targetRevision }),
      });
      return {
        delegation: input.registry.delegations.setIntegrationStatus(delegation.id, input.status),
        integration,
      };
    },
  };
}

/** Default adapter instance; runtime wiring discovers the installed tools once at startup. */
export const gentleShellAdapter: DelegationAdapter = createGentleShellAdapter();
