/**
 * Investigated Gentle Shell surfaces and the capability verdicts derived from them
 * (PRD section 5).
 *
 * A capability is only `supported` when the installed tool schema proves the adapter can
 * intercept that path. Everything else is declared `unsupported`, and `advertiseIsolation`
 * stays false so the prompt and diagnostics never promise isolation the runtime cannot deliver.
 */

import type { CapabilityStatus, DelegationCapabilities, DiscoveryResult } from "./types.ts";

/** Package names of the delegation tools this adapter binds. */
export const GENTLE_SHELL_RUN_TOOL = "subagent_run";
export const GENTLE_SHELL_CONTINUE_TOOL = "subagent_continue";

/** Launch argument selecting the working directory inside the parent's clone. */
export const WORKSPACE_FIELD = "workspace_root";
/** Launch argument selecting an independent repository; mutually exclusive with the workspace. */
export const REPOSITORY_FIELD = "repository_root";
/** Launch argument selecting task (synchronous) or background delivery. */
export const MODE_FIELD = "mode";

/** Versions the investigation targets are pinned to. */
export const PI_TARGET_VERSION = "1.10.0";
export const GENTLE_SHELL_TARGET_VERSION = "5.3.0";

/** One investigated upstream surface. */
export interface InvestigatedSurface {
  target: string;
  use: "intercepted" | "observed";
  detail: string;
}

/**
 * Investigated Gentle Shell surfaces (PRD section 5). Reference data only: nothing reports it at
 * runtime since `/workspace-status` stopped printing the pinned targets.
 * The pinned versions describe what was validated, not a guarantee about other revisions.
 */
export const GENTLE_SHELL_TARGETS = {
  pi: PI_TARGET_VERSION,
  gentleShell: GENTLE_SHELL_TARGET_VERSION,
  surfaces: [
    {
      target: GENTLE_SHELL_RUN_TOOL,
      use: "intercepted",
      detail:
        "Single-agent launch (agent, task, label, context, mode, workspace_root, repository_root) intercepted before dispatch, so every write-capable launch runs in a prepared child workspace.",
    },
    {
      target: GENTLE_SHELL_CONTINUE_TOOL,
      use: "observed",
      detail:
        "Resumes a finished task in its recorded cwd and accepts no working-directory field, so continuation resumes the retained workspace or recreates it and reports the fresh path.",
    },
    {
      target: WORKSPACE_FIELD,
      use: "intercepted",
      detail:
        "Declared cwd selector, restricted upstream to a worktree of the parent's clone and mutually exclusive with repository_root; this is the injection target.",
    },
    {
      target: "writer surface registry",
      use: "observed",
      detail:
        "Declared agent roles, capabilities and edit surfaces are read as classification metadata and are never rewritten or weakened.",
    },
    {
      target: "synchronous task results",
      use: "observed",
      detail:
        "Task-mode results carry the native task id and status in tool details, which correlate the delegation and record execution status.",
    },
    {
      target: "background result messages",
      use: "observed",
      detail:
        "Background completions arrive as separate messages carrying the same native task id, so they correlate without a pre-delivery hook.",
    },
  ],
} as const satisfies {
  pi: string;
  gentleShell: string;
  surfaces: readonly InvestigatedSurface[];
};

/** A write-capable delegation path the adapter cannot intercept. */
export interface UnsupportedPath {
  /** Stable identifier, used by strict mode and diagnostics. */
  id: string;
  reason: string;
}

/**
 * Write-capable paths that must never be advertised as isolated, derived from discovery.
 * Strict mode blocks a launch that would use one of them.
 */
export function unsupportedWriteCapablePaths(discovered: DiscoveryResult): UnsupportedPath[] {
  const paths: UnsupportedPath[] = [];
  if (!discovered.present) {
    paths.push({
      id: GENTLE_SHELL_RUN_TOOL,
      reason:
        "the delegation launch tool was not discovered, so no write-capable launch can be isolated",
    });
  }
  if (discovered.capabilities.toolCallMutation !== "supported") {
    paths.push({
      id: `${GENTLE_SHELL_RUN_TOOL}.${WORKSPACE_FIELD}`,
      reason: `the installed launch tool does not declare ${WORKSPACE_FIELD}, so its working directory cannot be injected`,
    });
  }
  paths.push({
    id: `${GENTLE_SHELL_RUN_TOOL}.${REPOSITORY_FIELD}`,
    reason: `a separate ${REPOSITORY_FIELD} delegates to another project: the plugin leaves that launch exactly as the model wrote it and never isolates it`,
  });
  if (discovered.capabilities.nestedDelegation !== "supported") {
    paths.push({
      id: `${GENTLE_SHELL_RUN_TOOL}.nested`,
      reason:
        "nested delegation cannot be intercepted, so a delegated agent could launch an unisolated writer",
    });
  }
  if (discovered.capabilities.continuation !== "supported") {
    paths.push({
      id: GENTLE_SHELL_CONTINUE_TOOL,
      reason: `the ${GENTLE_SHELL_CONTINUE_TOOL} tool was not discovered, so a finished task cannot be continued in a correlated workspace`,
    });
  }
  return paths;
}

/** Capability used to advertise (or refuse to advertise) workspace isolation. */
export function advertiseIsolation(capabilities: DelegationCapabilities): boolean {
  return (
    capabilities.toolCallMutation === "supported" &&
    capabilities.batchLaunch === "supported" &&
    capabilities.nestedDelegation === "supported"
  );
}

const UNSUPPORTED: CapabilityStatus = "unsupported";

/** Capabilities of an adapter that has not discovered anything yet. */
export function undiscoveredCapabilities(): DelegationCapabilities {
  return {
    toolCallMutation: UNSUPPORTED,
    backgroundMode: UNSUPPORTED,
    nestedDelegation: UNSUPPORTED,
    continuation: UNSUPPORTED,
    batchLaunch: UNSUPPORTED,
    completionHook: UNSUPPORTED,
  };
}
