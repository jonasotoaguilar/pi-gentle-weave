/**
 * Isolation policy resolution (PRD section 2).
 *
 * A role with write or test-side-effect capability is always isolated; the workspace is
 * never advertised as isolated when it is not. Unknown roles with write capability are
 * blocked in strict mode. An explorer needs enforced read-only behavior or the adapter must
 * isolate it instead.
 */

import type { WorkspaceConfig } from "../config.ts";
import type { AgentRole, RolePolicy } from "../types.ts";
import type { AdapterCapabilities } from "./classify.ts";

export function resolvePolicy(
  role: AgentRole,
  caps: AdapterCapabilities | undefined,
  config: WorkspaceConfig,
): RolePolicy {
  const capabilities = caps ?? {};
  const writeCapable = capabilities.write === true || capabilities.testSideEffects === true;

  if (role === "unknown") {
    if (writeCapable) return config.strict ? "blocked" : "isolated_write";
    return config.rolePolicies.unknown;
  }

  if (role === "explore") {
    if (writeCapable) return "isolated_write";
    return capabilities.readOnlyEnforced === true ? "parent_readonly" : "isolated_write";
  }

  if (writeCapable) return role === "verify" ? "isolated_verify" : "isolated_write";

  return config.rolePolicies[role];
}
