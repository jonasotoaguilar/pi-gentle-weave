/**
 * The Gentle Shell agent names this adapter knows, and the role each one has (PRD sections 2 and 5).
 *
 * The table is explicit and pinned to the Gentle Shell revision the adapter targets: a launch is
 * classified by an exact name in this table, by an exact declared role token (`worker`, `verify`,
 * `explore`) or by an explicit capability map. Nothing is inferred from a name substring, so a
 * name that merely mentions a role stays unclassified and its launch is left as written.
 */

import type { AdapterRoleMetadata } from "../roles/index.ts";

/**
 * Pinned agents of the pinned Gentle Shell revision: `gentle-ai-worker` and `jd-fix-agent` write,
 * `gentle-ai-verify` verifies, and `gentle-ai-explore` reads. An agent missing here is never
 * guessed: metadata the installed tools declare is the only other source.
 */
export const GENTLE_SHELL_AGENTS: Readonly<Record<string, AdapterRoleMetadata>> = {
  "gentle-ai-worker": { role: "worker", capabilities: { write: true } },
  "jd-fix-agent": { role: "worker", capabilities: { write: true } },
  "gentle-ai-verify": { role: "verify" },
  "gentle-ai-explore": { role: "explore", capabilities: { readOnlyEnforced: true } },
};
