/**
 * Automatic PR label picking for the chained-PR core.
 *
 * The most specific existing repository label wins (e.g. for `feat`:
 * `type:feature` > `feature` > `type:feat` > `feat`); at most one label
 * is ever returned and labels are never created. Labels already on the
 * linked issue are used only as a hint when the repository label list
 * has no match at all.
 */

import type { CommitType } from "./commits.ts";

/** Breaking-change candidates, most specific first. */
export const BREAKING_LABEL_CANDIDATES = [
  "type:breaking-change",
  "breaking-change",
  "type:breaking",
  "breaking",
] as const;

const TYPE_LABEL_CANDIDATES: Readonly<Record<CommitType, readonly string[]>> = {
  feat: ["type:feature", "feature", "type:feat", "feat", "enhancement"],
  fix: ["type:bug", "bug", "type:fix", "fix"],
  docs: ["type:documentation", "documentation", "type:docs", "docs"],
  chore: ["type:maintenance", "maintenance", "type:chore", "chore"],
  refactor: ["type:refactoring", "refactoring", "type:refactor", "refactor"],
  perf: ["type:performance", "performance", "type:perf", "perf", "enhancement"],
  test: ["type:tests", "tests", "type:testing", "testing", "type:test", "test"],
  ci: ["type:ci", "ci"],
  build: ["type:build", "build"],
  style: ["type:style", "style"],
  revert: ["type:revert", "revert"],
};

export interface PickLabelInput {
  /** Labels that exist on the repository. */
  availableLabels: readonly string[];
  type: CommitType | string;
  breaking?: boolean;
  /** Labels on the linked issue, used only as a hint (see module doc). */
  issueLabels?: readonly string[];
}

/**
 * Ordered candidates for a commit type. Breaking commits try the
 * breaking-change candidates first and fall back to the type mapping.
 */
export function labelCandidatesFor(type: CommitType | string, breaking = false): string[] {
  const typeCandidates = TYPE_LABEL_CANDIDATES[type.toLowerCase() as CommitType] ?? [
    type.toLowerCase(),
  ];
  if (!breaking) return [...typeCandidates];
  return [...new Set([...BREAKING_LABEL_CANDIDATES, ...typeCandidates])];
}

function findMatch(candidates: readonly string[], labels: readonly string[]): string | null {
  const byLower = new Map(labels.map((label) => [label.toLowerCase(), label]));
  for (const candidate of candidates) {
    const match = byLower.get(candidate.toLowerCase());
    if (match !== undefined) return match;
  }
  return null;
}

/**
 * Pick the single most specific existing label for a layer, or `null`
 * when the repository has no matching label (the caller then skips
 * labeling and reports it). Issue labels are consulted only when the
 * repository labels produced no match.
 */
export function pickLabel(input: PickLabelInput): string | null {
  const candidates = labelCandidatesFor(input.type, input.breaking ?? false);
  const fromRepo = findMatch(candidates, input.availableLabels);
  if (fromRepo !== null) return fromRepo;
  if (input.issueLabels && input.issueLabels.length > 0) {
    return findMatch(candidates, input.issueLabels);
  }
  return null;
}
