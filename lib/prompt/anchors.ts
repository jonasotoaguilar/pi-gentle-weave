/**
 * Deterministic prompt anchors (PRD section 11).
 *
 * Anchors are versioned compatibility data, not universal guarantees. They are matched
 * exactly (a whole line), never by fuzzy search or replace of similarly named content.
 */

export interface AnchorSet {
  /** Version tag embedded in the idempotence marker. */
  version: string;
  /** Exact validated parallel-writers rule line. */
  parallelWriters: string;
  /** Exact section headings, in priority order. */
  headings: readonly string[];
}

export const ANCHORS_V1: AnchorSet = {
  version: "v1",
  parallelWriters:
    "Parallel writers only with disjoint Allowed edit surfaces (runtime-enforced) or isolated worktrees.",
  headings: ["## Safety", "## Delegation Rules"],
};
