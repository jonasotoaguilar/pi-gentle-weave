import { describe, expect, it } from "vitest";
import { DETECTORS, detectFindings } from "../../../lib/content-quality/detect/registry.ts";
import type { DetectContext } from "../../../lib/content-quality/detect/types.ts";
import type { ContentItem } from "../../../lib/content-quality/extract/types.ts";
import { RULES } from "../../../lib/content-quality/policy/catalog.ts";
import {
  type ContentQualityConfig,
  type ContentQualityProfile,
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

function item(
  surface: ContentItem["surface"],
  text: string,
  file = "a.ts",
  startLine = 1,
): ContentItem {
  return {
    surface,
    subtype: "test",
    text,
    normalized: text.toLowerCase(),
    location: { file, startLine, endLine: startLine },
    context: {},
    change: { added: text },
    origin: { toolCallId: "c1", toolName: "write" },
    confidence: "structural",
  };
}

function ctx(
  items: ContentItem[],
  profile: ContentQualityProfile = resolveProfile({
    ...defaultContentQualityConfig,
    enabled: true,
  }),
  hunks: DetectContext["hunks"] = [],
): DetectContext {
  return { items, hunks, profile, fileExists: () => false };
}

const withConfig = (patch: Partial<ContentQualityConfig>): ContentQualityProfile =>
  resolveProfile({ ...defaultContentQualityConfig, enabled: true, ...patch });

describe("detector registry", () => {
  it("registers exactly the 13 detectors", () => {
    expect(Object.keys(DETECTORS).sort()).toEqual([
      "CQ-COM-001",
      "CQ-COM-002",
      "CQ-COM-003",
      "CQ-COM-004",
      "CQ-COM-005",
      "CQ-COM-006",
      "CQ-COM-007",
      "CQ-COM-008",
      "CQ-COM-009",
      "CQ-COM-010",
      "CQ-COM-011",
      "CQ-DST-001",
      "CQ-DST-003",
    ]);
    for (const [ruleId, detector] of Object.entries(DETECTORS)) {
      expect(detector.ruleId).toBe(ruleId);
      expect(RULES.some((rule) => rule.id === ruleId)).toBe(true);
    }
  });

  it("runs only enabled rules for a banner item", () => {
    const findings = detectFindings(
      ctx([item("comment", "----------------------------------------")]),
    );
    expect(findings.map((f) => f.ruleId)).toEqual(["CQ-COM-002"]);
    expect(findings[0]?.match).toBe("----------------------------------------");
    expect(findings[0]?.evidence).toContain("banner");
  });

  it("honors rule-level disable, surface disable, and module disable", () => {
    const banner = [item("comment", "----------------------------------------")];
    expect(detectFindings(ctx(banner, withConfig({ rules: { "CQ-COM-002": "off" } })))).toEqual([]);
    expect(
      detectFindings(
        ctx(
          banner,
          withConfig({
            surfaces: { ...defaultContentQualityConfig.surfaces, comment: "off" },
          }),
        ),
      ),
    ).toEqual([]);
    expect(detectFindings(ctx(banner, withConfig({ enabled: false })))).toEqual([]);
  });

  it("relational rules abstain without their collaborators (no adjacent code here)", () => {
    const comment = [item("comment", "TODO: handle empty input")];
    const findings = detectFindings(ctx(comment));
    expect(findings.map((f) => f.ruleId)).toEqual(["CQ-COM-003"]);
    expect(findings.some((f) => f.ruleId === "CQ-COM-004")).toBe(false);
  });

  it("orders findings by catalog rule order, then file and line", () => {
    const findings = detectFindings(
      ctx([
        item("comment", "TODO: handle empty input", "b.ts", 5),
        item("comment", "TODO: handle empty input", "a.ts", 9),
        item("comment", "----------------------------------------", "a.ts", 1),
      ]),
    );
    expect(findings.map((f) => [f.ruleId, f.file, f.startLine])).toEqual([
      ["CQ-COM-002", "a.ts", 1],
      ["CQ-COM-003", "a.ts", 9],
      ["CQ-COM-003", "b.ts", 5],
    ]);
  });

  it("collapses duplicate findings and never emits empty match or evidence", () => {
    const dup = item("comment", "----------------------------------------");
    const findings = detectFindings(ctx([dup, dup]));
    expect(findings).toHaveLength(1);
    for (const finding of findings) {
      expect(finding.match.trim()).not.toBe("");
      expect(finding.evidence.trim()).not.toBe("");
    }
  });
});
