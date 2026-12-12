/**
 * Role classification from adapter metadata (PRD section 2).
 *
 * Classification is deterministic: the adapter-declared role token is matched exactly
 * against the declared role set, or through an explicit capability mapping supplied by the
 * adapter. Names, substrings and model inference are never used.
 */

import type { AgentRole } from "../types.ts";

export interface AdapterCapabilities {
  /** The agent may modify files. */
  write?: boolean;
  /** The agent may run tests or other commands with side effects. */
  testSideEffects?: boolean;
  /** The adapter enforces read-only behavior for this agent. */
  readOnlyEnforced?: boolean;
}

export interface AdapterRoleMetadata {
  /** Role token declared by the adapter (e.g. "worker", "verify", "explore"). */
  role?: string;
  capabilities?: AdapterCapabilities;
}

/** Role tokens the adapter may declare directly. */
export const ADAPTER_DECLARED_ROLES = ["worker", "verify", "explore"] as const;

/** Explicit mapping for adapters whose role tokens differ from ours. Never inferred. */
export type CapabilityMap = Readonly<Record<string, AgentRole>>;

export function classifyRole(
  meta: AdapterRoleMetadata,
  capabilityMap: CapabilityMap = {},
): AgentRole {
  const declared = typeof meta.role === "string" ? meta.role.trim() : "";
  if (declared === "") return "unknown";

  if ((ADAPTER_DECLARED_ROLES as readonly string[]).includes(declared)) {
    return declared as AgentRole;
  }

  if (Object.hasOwn(capabilityMap, declared)) {
    const mapped = capabilityMap[declared];
    if (mapped !== undefined) return mapped;
  }

  return "unknown";
}
