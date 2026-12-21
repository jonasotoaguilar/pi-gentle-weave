/**
 * Feedback composer (proposal section 6.3): renders findings into the single non-blocking
 * steer message using only catalog descriptors (`RULES_BY_ID`) — the catalog is the single
 * source of truth for wording, so a finding line is `rule.message` with `{match}`,
 * `{evidence}` and `{fix}` substituted. The rendered message is read by an LLM agent, so it
 * carries no rule ids (they stay in findings/tests/docs for traceability) and no footer: the
 * short header carries the non-blocking escape hatch once. Line format:
 * `- <severity> L<line> <rendered message>` with severity `error` | `warning` | `info` (the
 * edited file is implicit in the per-tool-call feedback). Priority order: severity error before warning before info; within a severity, CQ-DST-001
 * (freshness risk) first; then file, start line, then catalog order. Pure: no I/O, no Pi imports.
 */

import type { Finding } from "../detect/types.ts";
import {
  RULE_SEVERITIES,
  RULES,
  RULES_BY_ID,
  type RuleDescriptor,
  type RuleSeverity,
} from "../policy/catalog.ts";

export const CONTENT_QUALITY_HEADER = "Comments — advisory, keep what applies.";

const SEVERITY_RANK: Record<RuleSeverity, number> = Object.fromEntries(
  RULE_SEVERITIES.map((severity, index) => [severity, index]),
) as Record<RuleSeverity, number>;

const CATALOG_INDEX: Readonly<Record<string, number>> = Object.fromEntries(
  RULES.map((rule, index) => [rule.id, index]),
);

function severityRank(finding: Finding, rules: Readonly<Record<string, RuleDescriptor>>): number {
  const rule = rules[finding.ruleId];
  // Unknown rule ids cannot come from the detectors; treat them as warnings.
  return rule === undefined ? SEVERITY_RANK.warning : SEVERITY_RANK[rule.severity];
}

function catalogIndex(finding: Finding): number {
  return CATALOG_INDEX[finding.ruleId] ?? RULES.length;
}

/**
 * Order findings for delivery and budgeting: error, then warning, then info; CQ-DST-001
 * leads its severity tier (warning); then file, start line, and catalog order.
 * Returns a new array; the input is not mutated.
 */
export function orderFindings(
  findings: readonly Finding[],
  rules: Readonly<Record<string, RuleDescriptor>> = RULES_BY_ID,
): Finding[] {
  return [...findings].sort((a, b) => {
    const rank = severityRank(a, rules) - severityRank(b, rules);
    if (rank !== 0) return rank;
    // Freshness risk first within its severity (CQ-DST-001 is a warning rule).
    const staleRank = (a.ruleId === "CQ-DST-001" ? 0 : 1) - (b.ruleId === "CQ-DST-001" ? 0 : 1);
    if (staleRank !== 0) return staleRank;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;
    return catalogIndex(a) - catalogIndex(b);
  });
}

/** Maximum words allowed on any rendered finding line. */
export const MAX_FINDING_LINE_WORDS = 60;

function wordsOf(text: string): string[] {
  const trimmed = text.trim();
  return trimmed === "" ? [] : trimmed.split(/\s+/);
}

/** Truncate to `maxWords` words, marking any elision with a trailing ellipsis on the last kept word. */
function clampWords(text: string, maxWords: number): string {
  const words = wordsOf(text);
  if (words.length <= maxWords) return text;
  if (maxWords <= 0) return "";
  return `${words.slice(0, maxWords).join(" ")}…`;
}

function renderMessage(
  finding: Finding,
  rule: RuleDescriptor,
  match: string = finding.match,
  evidence: string = finding.evidence,
): string {
  return rule.message.replace(/\{(match|evidence|fix)\}/g, (_placeholder, name: string) => {
    if (name === "match") return match;
    if (name === "evidence") return evidence;
    return rule.fix;
  });
}

/**
 * Render one finding line, clamping `match`/`evidence` when the full line would exceed the
 * word limit. The severity label, line location, catalog wording, and `fix` direction are
 * never cut; only the substituted snippets shrink (with an ellipsis marking the elided part).
 */
function renderLine(finding: Finding, rule: RuleDescriptor, includeFile: boolean): string {
  const prefix = `- ${rule.severity} ${includeFile ? `${finding.file}:` : ""}L${finding.startLine} `;
  const build = (match: string, evidence: string): string =>
    `${prefix}${renderMessage(finding, rule, match, evidence)}`;
  const full = build(finding.match, finding.evidence);
  if (wordsOf(full).length <= MAX_FINDING_LINE_WORDS) return full;

  const hasMatch = rule.message.includes("{match}");
  const hasEvidence = rule.message.includes("{evidence}");
  const fixedWords = wordsOf(build("", "")).length;
  const budget = Math.max(0, MAX_FINDING_LINE_WORDS - fixedWords);
  const matchWords = wordsOf(finding.match).length;
  const evidenceWords = wordsOf(finding.evidence).length;
  const presentWords = (hasMatch ? matchWords : 0) + (hasEvidence ? evidenceWords : 0);

  let matchBudget = matchWords;
  let evidenceBudget = evidenceWords;
  if (presentWords > budget) {
    if (hasMatch && hasEvidence) {
      const minEach = budget >= 2 ? 1 : 0;
      matchBudget = Math.max(minEach, Math.floor((budget * matchWords) / presentWords));
      evidenceBudget = budget - matchBudget;
      if (evidenceBudget < minEach) {
        evidenceBudget = minEach;
        matchBudget = Math.max(0, budget - evidenceBudget);
      }
    } else if (hasMatch) {
      matchBudget = budget;
    } else if (hasEvidence) {
      evidenceBudget = budget;
    }
  }

  let match = clampWords(finding.match, hasMatch ? matchBudget : matchWords);
  let evidence = clampWords(finding.evidence, hasEvidence ? evidenceBudget : evidenceWords);
  // Guarantee the limit even if a placeholder repeats in the template: keep trimming the
  // longer rendered snippet (ellipsis kept) until the line fits.
  while (wordsOf(build(match, evidence)).length > MAX_FINDING_LINE_WORDS) {
    const mWords = wordsOf(match).length;
    const eWords = wordsOf(evidence).length;
    if (mWords === 0 && eWords === 0) break;
    if (hasMatch && mWords > 0 && (!hasEvidence || mWords >= eWords)) {
      match = clampWords(match, mWords - 1);
    } else if (hasEvidence && eWords > 0) {
      evidence = clampWords(evidence, eWords - 1);
    } else if (mWords > 0) {
      match = clampWords(match, mWords - 1);
    } else {
      break;
    }
  }
  return build(match, evidence);
}

/**
 * Compose the feedback message for one tool call, or `null` when there is nothing to say.
 * `plan.reported` is the fallback finding list when `findings` is not supplied; `rules`
 * defaults to the catalog. Findings without a catalog descriptor are skipped (rendering only
 * ever comes from the catalog). Format: the header line, then one line per finding without a
 * blank line between them (`- <severity> L<line> <rendered message>`); the file path is
 * omitted because the message is delivered right after the edit of that file, and is only
 * added (`- <severity> <file>:L<line> ...`) when the message covers findings from more than
 * one file (a multi-file patch). No footer and no rule ids.
 */
export function composeFeedback(
  plan: { readonly reported: readonly Finding[] },
  findings: readonly Finding[] | undefined,
  rules: Readonly<Record<string, RuleDescriptor>> = RULES_BY_ID,
): string | null {
  const source = findings ?? plan.reported;
  const ordered = orderFindings(source, rules);
  const rendered: { finding: Finding; rule: RuleDescriptor }[] = [];
  for (const finding of ordered) {
    const rule = rules[finding.ruleId];
    if (rule === undefined) continue;
    rendered.push({ finding, rule });
  }
  if (rendered.length === 0) return null;
  const includeFile = new Set(rendered.map(({ finding }) => finding.file)).size > 1;
  const lines = rendered.map(({ finding, rule }) => renderLine(finding, rule, includeFile));
  return [CONTENT_QUALITY_HEADER, ...lines].join("\n");
}
