/**
 * Role protection for reconciliation.
 *
 * Only a writer role may publish into a parent workspace. A verify result (source edits or test
 * outputs) and a read-only/unknown role are reported for discard or diagnosis, never merged.
 */

import type { ChangeEntry } from "../git/index.ts";
import type { AgentRole } from "../types.ts";
import type { ProtectedChange } from "./types.ts";

export interface RoleProtectionResult {
  role: AgentRole;
  /** Changes the role may reconcile. */
  allowed: ChangeEntry[];
  /** Changes that must not be merged; the caller discards or retains them for diagnosis. */
  unexpected: ProtectedChange[];
}

const REFUSAL: Record<AgentRole, string | null> = {
  worker: null,
  verify: "verify agents never reconcile source edits or test outputs",
  explore: "explore agents run read-only in the parent workspace and publish nothing",
  unknown: "an unclassified role may not publish changes into a parent workspace",
};

export function verifyRoleProtection(
  role: AgentRole,
  changes: readonly ChangeEntry[],
): RoleProtectionResult {
  const reason = REFUSAL[role];
  if (reason === null) {
    return { role, allowed: [...changes], unexpected: [] };
  }
  return {
    role,
    allowed: [],
    unexpected: changes.map((change) => ({
      path: change.path,
      status: change.status,
      reason,
    })),
  };
}
