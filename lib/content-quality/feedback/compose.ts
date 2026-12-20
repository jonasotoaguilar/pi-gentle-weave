/**
 * Feedback composer (proposal section 6.3): renders findings into the single non-blocking
 * steer message using only catalog descriptors (`RULES_BY_ID`) — the catalog is the single
 * source of truth for wording, so a finding line is `rule.message` with `{match}`,
 * `{evidence}` and `{fix}` substituted. Priority order: objective before suspect before
 * preference; within suspect, CQ-DST-001 (freshness risk) first; within a tier, by file,
 * then start line, then catalog order. Pure: no I/O, no Pi imports.
 */

import type { Finding } from "../detect/types.ts";
import { RULES, RULES_BY_ID, type RuleDescriptor, type RuleKind } from "../policy/catalog.ts";

export const CONTENT_QUALITY_HEADER = "Content quality — non-blocking, act only where it helps.";

export const CONTENT_QUALITY_FOOTER = "Keep anything you judged useful; no reply needed.";

const KIND_RANK: Record<RuleKind, number> = { objective: 0, suspect: 1, preference: 2 };

const CATALOG_INDEX: Readonly<Record<string, number>> = Object.fromEntries(
  RULES.map((rule, index) => [rule.id, index]),
);

function kindRank(finding: Finding, rules: Readonly<Record<string, RuleDescriptor>>): number {
  const rule = rules[finding.ruleId];
  // Unknown rule ids cannot come from the detectors; treat them as suspect checks.
  return rule === undefined ? KIND_RANK.suspect : KIND_RANK[rule.kind];
}

function catalogIndex(finding: Finding): number {
  return CATALOG_INDEX[finding.ruleId] ?? RULES.length;
}

/**
 * Order findings for delivery and budgeting: objective, then suspect, then preference;
 * CQ-DST-001 leads the suspect tier; then file, start line, and catalog order.
 * Returns a new array; the input is not mutated.
 */
export function orderFindings(
  findings: readonly Finding[],
  rules: Readonly<Record<string, RuleDescriptor>> = RULES_BY_ID,
): Finding[] {
  return [...findings].sort((a, b) => {
    const rank = kindRank(a, rules) - kindRank(b, rules);
    if (rank !== 0) return rank;
    // Freshness risk first among suspects (CQ-DST-001 is a suspect rule).
    const staleRank = (a.ruleId === "CQ-DST-001" ? 0 : 1) - (b.ruleId === "CQ-DST-001" ? 0 : 1);
    if (kindRank(a, rules) === KIND_RANK.suspect && staleRank !== 0) return staleRank;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;
    return catalogIndex(a) - catalogIndex(b);
  });
}

function renderMessage(finding: Finding, rule: RuleDescriptor): string {
  return rule.message.replace(/\{(match|evidence|fix)\}/g, (_placeholder, name: string) => {
    if (name === "match") return finding.match;
    if (name === "evidence") return finding.evidence;
    return rule.fix;
  });
}

/**
 * Compose the feedback message for one tool call, or `null` when there is nothing to say.
 * `plan.reported` is the fallback finding list when `findings` is not supplied; `rules`
 * defaults to the catalog. Findings without a catalog descriptor are skipped (rendering only
 * ever comes from the catalog). Format: header, blank line, one line per finding
 * (`- <file>:L<startLine> (<ruleId>): <rendered message>`), blank line, footer.
 */
export function composeFeedback(
  plan: { readonly reported: readonly Finding[] },
  findings: readonly Finding[] | undefined,
  rules: Readonly<Record<string, RuleDescriptor>> = RULES_BY_ID,
): string | null {
  const source = findings ?? plan.reported;
  const ordered = orderFindings(source, rules);
  const lines: string[] = [];
  for (const finding of ordered) {
    const rule = rules[finding.ruleId];
    if (rule === undefined) continue;
    lines.push(
      `- ${finding.file}:L${finding.startLine} (${finding.ruleId}): ${renderMessage(finding, rule)}`,
    );
  }
  if (lines.length === 0) return null;
  return [CONTENT_QUALITY_HEADER, "", ...lines, "", CONTENT_QUALITY_FOOTER].join("\n");
}
