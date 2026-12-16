/**
 * Delegation adapter (PRD section 5). Gentle Shell is the only implemented adapter; the contract
 * stays modular so another delegation system can be added without touching the callers.
 */

export type { InvestigatedSurface, UnsupportedPath } from "./capabilities.ts";
export {
  advertiseIsolation,
  GENTLE_SHELL_CONTINUE_TOOL,
  GENTLE_SHELL_RUN_TOOL,
  GENTLE_SHELL_TARGET_VERSION,
  GENTLE_SHELL_TARGETS,
  MODE_FIELD,
  PI_TARGET_VERSION,
  REPOSITORY_FIELD,
  undiscoveredCapabilities,
  unsupportedWriteCapablePaths,
  WORKSPACE_FIELD,
} from "./capabilities.ts";
export { continuationNotice, continuationPlan } from "./continuation.ts";
export {
  createGentleShellAdapter,
  gentleShellAdapter,
  nativeDelegationFields,
  nativeDelegationMode,
  nativeDelegationTaskId,
  resolveAgent,
} from "./gentle-shell.ts";
export {
  attachLaunchPlan,
  batchPlan,
  interceptToolCall,
  readLaunchPlan,
} from "./intercept.ts";
export type {
  AgentMetadataMap,
  BatchPlanInput,
  BoundTool,
  CancelInput,
  CancelOutcome,
  CapabilityStatus,
  ClassifyArgs,
  ContinuationInput,
  ContinuationPlan,
  ContinueInput,
  DelegationAdapter,
  DelegationCapabilities,
  DelegationToolDescriptor,
  DiscoveryResult,
  IntegrationPublication,
  InterceptInput,
  InterceptResult,
  LaunchArgs,
  LaunchDecision,
  LaunchPlan,
  NativeDelegationResult,
  Observation,
  ObserveInput,
  PlannedAgent,
  PreparationDecision,
  PreparedLaunch,
  PrepareLaunch,
  PublishIntegrationInput,
  ResolvedAgent,
} from "./types.ts";
export { LAUNCH_PLAN_FIELD } from "./types.ts";
