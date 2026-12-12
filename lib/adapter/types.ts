/**
 * Delegation-adapter contract (PRD section 5).
 *
 * The adapter describes an existing delegation system, classifies its launches from declared
 * metadata, prepares isolated workspaces, rewrites the launch arguments and records correlation
 * and integration state. Nothing here imports Pi: runtime wiring lives in the host-facing files in `lib/`.
 */

import type { WorkspaceConfig } from "../config.ts";
import type { LifecycleContext } from "../lifecycle/index.ts";
import type { ExecutionStatus, IntegrationRecord, Registry } from "../registry/index.ts";
import type { AdapterCapabilities, AdapterRoleMetadata, CapabilityMap } from "../roles/index.ts";
import type {
  AgentRole,
  AttemptId,
  DelegationId,
  DelegationRecord,
  IntegrationStatus,
  RolePolicy,
  WorkspaceId,
} from "../types.ts";

/** Whether the installed upstream surface supports an interception path. */
export type CapabilityStatus = "supported" | "unsupported";

/**
 * Upstream surfaces the adapter investigates before it advertises isolation (PRD section 5).
 * An `unsupported` value is a declaration: the adapter never presents that path as isolated.
 */
export interface DelegationCapabilities {
  /** Launch arguments can be rewritten before dispatch: the cwd field is injectable. */
  toolCallMutation: CapabilityStatus;
  /** Background launches are supported and correlated through the native task id. */
  backgroundMode: CapabilityStatus;
  /** A delegated agent may delegate again and the nested launch is intercepted too. */
  nestedDelegation: CapabilityStatus;
  /** A finished task can be continued in its recorded session. */
  continuation: CapabilityStatus;
  /** Agents launched from one message each receive their own workspace. */
  batchLaunch: CapabilityStatus;
  /** Native result delivery can be enriched before the model sees it. */
  completionHook: CapabilityStatus;
}

/** One delegated launch argument object, exactly as the model produced it. */
export type LaunchArgs = Record<string, unknown>;

/**
 * Internal field the runtime layer attaches to a launch entry once its workspace is prepared.
 * It is removed again by `interceptToolCall`, so the upstream tool never sees it (the Gentle
 * Shell launch schema rejects unknown properties).
 */
export const LAUNCH_PLAN_FIELD = "pi_workspace_launch";

/** Prepared correlation for one launch entry. */
export interface LaunchPlan {
  delegationId: DelegationId;
  attemptId?: AttemptId;
  /** Isolated child workspace for this attempt; null when the agent stays on the parent. */
  workspaceId: WorkspaceId | null;
  /** Immediate parent workspace of a nested delegation. */
  parentWorkspaceId?: WorkspaceId | null;
  /** The launch entry was produced by an already delegated agent. */
  nested?: boolean;
}

/** Declared agent metadata, keyed by the exact agent name the delegation tool accepts. */
export type AgentMetadataMap = Readonly<Record<string, AdapterRoleMetadata>>;

/** Metadata of one installed delegation tool, as reported by the runtime layer. */
export interface DelegationToolDescriptor {
  name: string;
  /** Pinned upstream version string of the providing plugin, when reported. */
  version?: string;
  /** Property names of the tool's installed parameter schema. */
  parameters?: readonly string[];
  /** Agent metadata the upstream plugin declares, keyed by exact agent name. */
  agents?: AgentMetadataMap;
}

/** A delegation tool the adapter binds after discovery. */
export interface BoundTool {
  name: string;
  parameters: readonly string[];
  /** Launch argument that selects the working directory, or null when the tool accepts none. */
  workspaceField: string | null;
}

/** Result of probing the installed delegation system. */
export interface DiscoveryResult {
  present: boolean;
  capabilities: DelegationCapabilities;
  tools: BoundTool[];
  agents: AgentMetadataMap;
}

/** Arguments for role classification: metadata only, never a name substring. */
export interface ClassifyArgs {
  /**
   * The `agent` field of a delegation call (usually the exact agent name) or an inline
   * agent descriptor. Only declared role/capability metadata is read from it.
   */
  agent?: unknown;
  /** Declared metadata per agent name; defaults to the adapter's discovery result. */
  agents?: AgentMetadataMap;
  /** Explicit token-to-role mapping for adapters whose tokens differ from ours. */
  capabilityMap?: CapabilityMap;
}

/** Role and declared capabilities resolved for one agent. */
export interface ResolvedAgent {
  /** Exact agent name, when the call named one. Never used to infer a role. */
  name: string | null;
  role: AgentRole;
  capabilities: AdapterCapabilities;
}

/** Decision of launch interception. */
export type LaunchDecision = "allowed" | "isolated" | "blocked";

/** Decision of workspace preparation; `parent` leaves the agent exactly as the model wrote it. */
export type PreparationDecision = "isolated" | "parent" | "blocked";

/** Input of workspace preparation for one delegation attempt. */
export interface PrepareLaunch extends LifecycleContext {
  /** Workspace the delegating agent runs in: the root workspace, or the nested parent child. */
  parentWorkspaceId: WorkspaceId;
  role: AgentRole;
  delegationId: DelegationId;
  /** Declared capabilities of the launched agent, reported as adapter metadata. */
  capabilities?: AdapterCapabilities;
  /** Declared metadata per agent name, when the caller resolved it out of band. */
  agents?: AgentMetadataMap;
  capabilityMap?: CapabilityMap;
}

/** Prepared workspace of one delegation attempt. */
export interface PreparedLaunch {
  role: AgentRole;
  policy: RolePolicy;
  decision: PreparationDecision;
  /** Workspace the agent runs in: the isolated child, or the parent when it is left untouched. */
  workspaceId: WorkspaceId | null;
  /** Directory to inject as the working root; null when nothing is injected. */
  workspaceRoot: string | null;
  /** Why isolation was refused or downgraded; null when the decision needs no explanation. */
  reason: string | null;
}

/** Native delegation result payload, as returned by the launch or completion surface. */
export interface NativeDelegationResult {
  [key: string]: unknown;
}

/** Correlation and statuses observed from one native delegation result. */
export interface Observation {
  delegationId: DelegationId | null;
  attemptId: AttemptId | null;
  taskId: string | null;
  /** The registry already stores this native task id for the correlated delegation. */
  correlated: boolean;
  executionStatus: ExecutionStatus | null;
  /** Integration state of the correlated delegation; never inferred from execution. */
  integrationStatus: IntegrationStatus | null;
}

/** Input of result observation. */
export interface ObserveInput {
  registry: Registry;
  /** Internal delegation id recorded at interception. */
  delegationId?: DelegationId | null;
  result: NativeDelegationResult;
}

/** Input of cancellation. */
export interface CancelInput {
  registry: Registry;
  taskId: string;
}

/** Outcome of a cancellation request. */
export interface CancelOutcome {
  delegation: DelegationRecord | null;
  executionStatus: ExecutionStatus | null;
  /** Integration state is independent of cancellation and is reported unchanged. */
  integrationStatus: IntegrationStatus | null;
}

/** Recorded integration state of one delegation. */
export interface IntegrationPublication {
  delegation: DelegationRecord;
  integration: IntegrationRecord;
}

/** Input of an integration publication. */
export interface PublishIntegrationInput {
  registry: Registry;
  delegationId: DelegationId;
  /** Recorded integration state; the caller owns the reconciliation verdict. */
  status: IntegrationStatus;
  sourceRevision?: string | null;
  targetRevision?: string | null;
}

/** Decision for continuing a finished delegation. */
export interface ContinuationPlan {
  delegationId: DelegationId;
  attemptId: AttemptId | null;
  role: AgentRole | null;
  parentWorkspaceId: WorkspaceId | null;
  action: "resume" | "recreate" | "unavailable";
  workspaceId: WorkspaceId | null;
  /** Directory the continued attempt must run in. */
  workspaceRoot: string | null;
  /** Message the continued agent must receive: old reads and paths are stale. */
  notice: string;
  reason: string | null;
}

/** Input of a continuation decision. */
export interface ContinuationInput {
  registry: Registry;
  delegationId: DelegationId;
  /** Integration outcome of the prior attempt; defaults to the delegation record. */
  priorIntegration?: IntegrationStatus;
}

/** Input of adapter-owned continuation: the decision plus workspace recreation. */
export interface ContinueInput extends LifecycleContext {
  delegationId: DelegationId;
  priorIntegration?: IntegrationStatus;
}

/** Input of launch interception. */
export interface InterceptInput {
  toolName: string;
  /** Arguments of one call, or of every delegation call issued from one message. */
  input: LaunchArgs | readonly LaunchArgs[];
  adapter: DelegationAdapter;
  registry: Registry;
  config: WorkspaceConfig;
  /**
   * Indices of entries the runtime deliberately left exactly as the model wrote them, because the
   * launch names a worktree this plugin does not isolate (a path outside the clone, for example).
   * Such an entry is neither isolated nor refused: upstream validates the field itself.
   */
  preserved?: readonly number[];
}

/** Result of launch interception. */
export interface InterceptResult {
  input: LaunchArgs | readonly LaunchArgs[];
  decision: LaunchDecision;
  reason?: string;
}

/** Planned agent of one batch of launches. */
export interface PlannedAgent {
  agentIndex: number;
  role: AgentRole;
  /** Isolated workspace of this entry; null when it stays on the parent. */
  workspaceId: WorkspaceId | null;
  /** Immediate parent workspace, inherited by nested delegation and by read-only exploration. */
  parentWorkspaceId: WorkspaceId | null;
  nested: boolean;
  delegationId: DelegationId | null;
}

/** Input of batch planning. */
export interface BatchPlanInput {
  input: LaunchArgs | readonly LaunchArgs[];
  adapter: Pick<DelegationAdapter, "classify" | "capabilitiesFor">;
}

/** The delegation-adapter contract. One implementation per supported delegation system. */
export interface DelegationAdapter {
  readonly name: string;
  readonly version: string;
  /** Latest discovery result; all-unsupported until `discover` has run. */
  readonly discovery: DiscoveryResult;
  discover(tools: readonly DelegationToolDescriptor[]): DiscoveryResult;
  classify(args: ClassifyArgs): AgentRole;
  /** Declared capabilities of the agent named in `args`; policy resolution needs them. */
  capabilitiesFor(args: ClassifyArgs): AdapterCapabilities;
  prepare(launch: PrepareLaunch): Promise<PreparedLaunch>;
  observe(input: ObserveInput): Observation;
  cancel(input: CancelInput): CancelOutcome;
  /** Continue a finished delegation, recreating its workspace when that is safe. */
  continue(input: ContinueInput): Promise<ContinuationPlan>;
  publishIntegration(input: PublishIntegrationInput): IntegrationPublication;
}
