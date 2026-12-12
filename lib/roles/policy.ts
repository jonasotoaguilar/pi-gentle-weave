/**
 * Isolation policy resolution (PRD section 2).
 *
 * The plugin manages only `worker` and `verify` launches: a worker is isolated and a verifier gets
 * its own verification workspace. Every other agent — explore, review and judge agents, and any
 * agent that is not classified — is left exactly as the model wrote it, so no capability, name or
 * strict setting ever turns it into a managed launch.
 */

import type { WorkspaceConfig } from "../config.ts";
import type { AgentRole, RolePolicy } from "../types.ts";

/** Roles that get a managed child workspace; nothing else is managed. */
export const MANAGED_ROLES: readonly AgentRole[] = ["worker", "verify"];

export function resolvePolicy(role: AgentRole, config: WorkspaceConfig): RolePolicy {
  if (!MANAGED_ROLES.includes(role)) return "untouched";
  return config.rolePolicies[role];
}
