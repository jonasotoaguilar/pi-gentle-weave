/**
 * Isolation policy resolution (PRD section 2).
 *
 * The plugin manages only `worker` launches: a worker is isolated into its own child workspace.
 * Every other agent — `verify`, `explore`, review and judge agents, and any agent that is not
 * classified — is left exactly as the model wrote it, so no capability, name or strict setting ever
 * turns it into a managed launch.
 */

import type { WorkspaceConfig } from "../config.ts";
import type { AgentRole, RolePolicy } from "../types.ts";

/** Roles the plugin manages; only `worker` gets an isolated child workspace. */
export const MANAGED_ROLES: readonly AgentRole[] = ["worker"];

export function resolvePolicy(role: AgentRole, config: WorkspaceConfig): RolePolicy {
  if (!MANAGED_ROLES.includes(role)) return "untouched";
  return config.rolePolicies[role];
}
