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
  profile: ContentQualityProfile = resolveProfile(defaultContentQualityConfig),
  hunks: DetectContext["hunks"] = [],
): DetectContext {
  return { items, hunks, profile, fileExists: () => false };
}

const withConfig = (patch: Partial<ContentQualityConfig>): ContentQualityProfile =>
  resolveProfile({ ...defaultContentQualityConfig, ...patch });

describe("detector registry", () => {
  it("registers exactly the 26 detectors (16 T3 + 10 T4)", () => {
    expect(Object.keys(DETECTORS).sort()).toEqual([
      "CQ-CLI-001",
      "CQ-CLI-002",
      "CQ-CLI-003",
      "CQ-COM-001",
      "CQ-COM-002",
      "CQ-COM-003",
      "CQ-COM-004",
      "CQ-COM-005",
      "CQ-COM-006",
      "CQ-COM-007",
      "CQ-DOC-001",
      "CQ-DOC-002",
      "CQ-DOC-003",
      "CQ-DOC-004",
      "CQ-DST-001",
      "CQ-DST-002",
      "CQ-DST-003",
      "CQ-TOOL-001",
      "CQ-TOOL-002",
      "CQ-TOOL-003",
      "CQ-UI-001",
      "CQ-UI-002",
      "CQ-UI-003",
      "CQ-UI-004",
      "CQ-UI-005",
      "CQ-UI-006",
    ]);
    for (const [ruleId, detector] of Object.entries(DETECTORS)) {
      expect(detector.ruleId).toBe(ruleId);
      expect(RULES.some((rule) => rule.id === ruleId)).toBe(true);
    }
  });

  it("runs only enabled rules for a leak item", () => {
    const findings = detectFindings(ctx([item("ui.copy", "Field user_id is required")]));
    expect(findings.map((f) => f.ruleId)).toEqual(["CQ-UI-001"]);
    expect(findings[0]?.match).toBe("user_id");
    expect(findings[0]?.evidence).toContain("user_id");
  });

  it("honors rule-level disable, surface disable, and module disable", () => {
    const leak = [item("ui.copy", "Field user_id is required")];
    expect(detectFindings(ctx(leak, withConfig({ rules: { "CQ-UI-001": "off" } })))).toEqual([]);
    expect(
      detectFindings(
        ctx(
          leak,
          withConfig({
            surfaces: { ...defaultContentQualityConfig.surfaces, "ui.copy": "off" },
          }),
        ),
      ),
    ).toEqual([]);
    expect(detectFindings(ctx(leak, withConfig({ enabled: false })))).toEqual([]);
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
        item("ui.copy", "Field user_id is required", "b.ts", 5),
        item("comment", "TODO: handle empty input", "a.ts", 9),
        item("ui.copy", "Value fetchUser failed", "a.ts", 2),
        item("comment", "----------------------------------------", "a.ts", 1),
      ]),
    );
    expect(findings.map((f) => [f.ruleId, f.file, f.startLine])).toEqual([
      ["CQ-COM-002", "a.ts", 1],
      ["CQ-COM-003", "a.ts", 9],
      ["CQ-UI-001", "a.ts", 2],
      ["CQ-UI-001", "b.ts", 5],
    ]);
  });

  it("collapses duplicate findings and never emits empty match or evidence", () => {
    const dup = item("ui.copy", "Field user_id is required");
    const findings = detectFindings(ctx([dup, dup]));
    expect(findings).toHaveLength(1);
    for (const finding of findings) {
      expect(finding.match.trim()).not.toBe("");
      expect(finding.evidence.trim()).not.toBe("");
    }
  });
});
