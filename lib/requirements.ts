/**
 * Gentle Shell requirement probe (I9, S7).
 *
 * This plugin's design depends on Gentle Shell: the session-worktree registry that lets a
 * session write into a registered worktree, the `agent-status` panel feed, and the
 * orchestrator delegation workflow. Loading under plain Pi therefore degrades honestly
 * instead of half-working: the ODD route, adoption and the move are skipped and the
 * primary-checkout write guard keeps blocking.
 *
 * The probe is read-only. It checks, without ever writing, registering or invoking a
 * tool, that the host exposes each surface the plugin actually uses:
 *
 * - `appendEntry`: the ODD route and adoption register a worktree with Gentle Shell by
 *   appending a `gentle-pi.session-worktree/v1` session entry (S10), so without it a
 *   redirected write would hit the outside-root safety policy.
 * - `getAllTools`: the delegation adapter discovers Gentle Shell's `subagent_run` /
 *   `subagent_continue` tools from the host's tool inventory at `session_start` (and the
 *   inventory can change between turns, which is why `before_agent_start` re-probes).
 *   The surface is present when the inventory can be read as an array; an inventory with
 *   no delegation tools yet is still a readable surface, and discovery reports that
 *   separately through the adapter.
 * - `registerTool`: the `workspace_reconcile` decision tool is registered through it;
 *   without it the retained-result surface cannot be offered at all.
 *
 * Probing never throws: a host (or a surface accessor) that throws is reported as
 * unavailable with that surface named in `missing`.
 */

import type { WorkspaceConfig } from "./config.ts";

/** The host surfaces the probe inspects; only presence/readability is checked, never called for effect. */
export interface RequirementsHost {
  appendEntry?: unknown;
  getAllTools?: unknown;
  registerTool?: unknown;
}

export interface RequirementsResult {
  available: boolean;
  missing: string[];
  degraded: boolean;
}

/** One required Gentle Shell surface, named precisely with the use that requires it. */
export interface RequiredSurface {
  name: string;
  reason: string;
}

export const REQUIRED_SURFACES: readonly RequiredSurface[] = [
  {
    name: "appendEntry",
    reason:
      'appendEntry (session-worktree registration "gentle-pi.session-worktree/v1" for the ODD route and adoption)',
  },
  {
    name: "getAllTools",
    reason: "getAllTools (delegation tool inventory for subagent_run/subagent_continue discovery)",
  },
  {
    name: "registerTool",
    reason: "registerTool (workspace_reconcile tool registration)",
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Read one surface without ever propagating a throwing accessor or a throwing inventory. */
function surfacePresent(host: unknown, name: string): boolean {
  try {
    if (!isRecord(host)) return false;
    const value = host[name];
    if (typeof value !== "function") return false;
    if (name === "getAllTools") {
      // Reading the inventory is the probe; invoking a tool from it never happens.
      return Array.isArray((value as () => unknown).call(host));
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe a host for the Gentle Shell surfaces this plugin uses. Read-only and
 * throw-safe: the result names every missing surface in `missing`.
 */
export function probeGentleShell(host: RequirementsHost): RequirementsResult {
  const missing = REQUIRED_SURFACES.filter((surface) => !surfacePresent(host, surface.name)).map(
    (surface) => surface.reason,
  );
  const available = missing.length === 0;
  return { available, missing, degraded: !available };
}

/**
 * Requirement verdict for one configuration. A disabled plugin short-circuits before
 * probing: no inventory is read and the verdict is not a degradation, because nothing
 * the plugin would do is being skipped on its behalf.
 */
export function checkRequirements(input: {
  host: RequirementsHost;
  config: WorkspaceConfig;
}): RequirementsResult {
  if (!input.config.enabled) {
    return { available: true, missing: [], degraded: false };
  }
  return probeGentleShell(input.host);
}
