/**
 * Detector registry (proposal section 5, policy engine): all 26 detectors keyed by rule id
 * (16 T3 lexical/structural/reference + 10 T4 relational/consistency), plus
 * `detectFindings`, which runs only the rules the profile enables, in catalog order,
 * sorted within each rule by file/line. Pure: no I/O, no Pi imports.
 */

import { RULES } from "../policy/catalog.ts";
import { isRuleEnabled } from "../policy/profile.ts";
import {
  cli001Detector,
  cli002Detector,
  com002Detector,
  com003Detector,
  com005Detector,
  tool002Detector,
  tool003Detector,
  ui001Detector,
  ui002Detector,
  ui003Detector,
  ui004Detector,
} from "./lexical.ts";
import { doc001Detector } from "./reference.ts";
import {
  com004Detector,
  com006Detector,
  com007Detector,
  doc002Detector,
  doc004Detector,
  dst001Detector,
  dst002Detector,
  dst003Detector,
  ui005Detector,
  ui006Detector,
} from "./relational.ts";
import { cli003Detector, com001Detector, doc003Detector, tool001Detector } from "./structural.ts";
import type { DetectContext, Detector, Finding } from "./types.ts";

export const DETECTORS: Record<string, Detector> = {
  "CQ-COM-001": com001Detector,
  "CQ-COM-002": com002Detector,
  "CQ-COM-003": com003Detector,
  "CQ-COM-005": com005Detector,
  "CQ-COM-004": com004Detector,
  "CQ-COM-006": com006Detector,
  "CQ-COM-007": com007Detector,
  "CQ-DST-001": dst001Detector,
  "CQ-DST-002": dst002Detector,
  "CQ-DST-003": dst003Detector,
  "CQ-UI-001": ui001Detector,
  "CQ-UI-002": ui002Detector,
  "CQ-UI-003": ui003Detector,
  "CQ-UI-004": ui004Detector,
  "CQ-UI-005": ui005Detector,
  "CQ-UI-006": ui006Detector,
  "CQ-CLI-001": cli001Detector,
  "CQ-CLI-002": cli002Detector,
  "CQ-CLI-003": cli003Detector,
  "CQ-TOOL-001": tool001Detector,
  "CQ-TOOL-002": tool002Detector,
  "CQ-TOOL-003": tool003Detector,
  "CQ-DOC-001": doc001Detector,
  "CQ-DOC-002": doc002Detector,
  "CQ-DOC-003": doc003Detector,
  "CQ-DOC-004": doc004Detector,
};

function compareFindings(a: Finding, b: Finding): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.startLine !== b.startLine) return a.startLine - b.startLine;
  if (a.endLine !== b.endLine) return a.endLine - b.endLine;
  if (a.match !== b.match) return a.match < b.match ? -1 : 1;
  return 0;
}

/**
 * Run every enabled, registered detector in catalog rule order. Returns `[]` when the
 * module is disabled. Duplicate findings (same rule/file/line/match) collapse to one.
 */
export function detectFindings(ctx: DetectContext): Finding[] {
  if (!ctx.profile.enabled) return [];
  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const rule of RULES) {
    const detector = DETECTORS[rule.id];
    if (detector === undefined) continue;
    if (!isRuleEnabled(ctx.profile, rule.id)) continue;
    const ruleFindings = [...detector.detect(ctx)].sort(compareFindings);
    for (const finding of ruleFindings) {
      const key = `${finding.ruleId}\n${finding.file}\n${finding.startLine}\n${finding.endLine}\n${finding.match}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
    }
  }
  return findings;
}
