import { describe, expect, it } from "vitest";
import {
  CQ_RULE_IDS,
  DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES,
  DEFAULT_EXCLUDED_PATH_GLOBS,
  RULES,
  RULES_BY_ID,
  type RuleDescriptor,
  type Surface,
} from "../../../lib/content-quality/policy/catalog.ts";

const EXPECTED_IDS = [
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
] as const;

const SURFACE_PREFIX: Record<Surface, string> = {
  comment: "CQ-COM",
  docstring: "CQ-DST",
};

const BLAME_WORDS = [
  "you",
  "your",
  "must",
  "never",
  "always",
  "bad",
  "wrong",
  "careless",
  "sloppy",
  "poor",
];

function expectWellFormed(rule: RuleDescriptor): void {
  expect(rule.summary.trim(), rule.id).not.toBe("");
  expect(rule.rationale.trim(), rule.id).not.toBe("");
  expect(rule.fix.trim(), rule.id).not.toBe("");
  expect(rule.message.trim(), rule.id).not.toBe("");
  expect(rule.message, rule.id).not.toMatch(/CQ-(COM|DST)-\d{3}/);
  expect(rule.message, rule.id).toContain("{fix}");
  expect(rule.message.includes("{match}") || rule.message.includes("{evidence}"), rule.id).toBe(
    true,
  );
  for (const placeholder of rule.message.match(/\{[^}]+\}/g) ?? []) {
    expect(["{match}", "{evidence}", "{fix}"], `${rule.id} placeholder`).toContain(placeholder);
  }
  const words = rule.message.toLowerCase().split(/[^a-z]+/);
  for (const blame of BLAME_WORDS) {
    expect(words, `${rule.id} message avoids blame word "${blame}"`).not.toContain(blame);
  }
}

describe("content quality rule catalog", () => {
  it("ships exactly the 13 v3 rules with unique well-formed ids", () => {
    expect(CQ_RULE_IDS).toEqual([...EXPECTED_IDS]);
    expect(RULES.map((rule) => rule.id)).toEqual([...EXPECTED_IDS]);
    expect(new Set(RULES.map((rule) => rule.id)).size).toBe(13);
    for (const rule of RULES) {
      expect(rule.id).toMatch(/^CQ-(COM|DST)-\d{3}$/);
      expect(rule.id.startsWith(`${SURFACE_PREFIX[rule.surface]}-`), rule.id).toBe(true);
      expect(RULES_BY_ID[rule.id]).toBe(rule);
      expectWellFormed(rule);
    }
  });

  it("uses only valid surfaces, kinds, severities, evidence tiers and detector strategies", () => {
    const surfaces: Surface[] = ["comment", "docstring"];
    for (const rule of RULES) {
      expect(surfaces, rule.id).toContain(rule.surface);
      expect(["objective", "suspect", "preference"], rule.id).toContain(rule.kind);
      expect(["error", "warning", "info"], rule.id).toContain(rule.severity);
      expect(["experimental", "guidance", "editorial"], rule.id).toContain(rule.evidence);
      expect(
        ["lexical", "structural", "relational", "consistency", "reference"],
        rule.id,
      ).toContain(rule.detector.strategy);
      expect(rule.detector.params, rule.id).toBeTypeOf("object");
      expect(Array.isArray(rule.excludes), rule.id).toBe(true);
    }
  });

  it("maps the current 13 rules to LSP-style severities (error / warning / info)", () => {
    const expected: Record<string, string> = {
      "CQ-COM-001": "error",
      "CQ-COM-002": "warning",
      "CQ-COM-003": "error",
      "CQ-COM-004": "warning",
      "CQ-COM-005": "warning",
      "CQ-COM-006": "warning",
      "CQ-COM-007": "warning",
      "CQ-COM-008": "info",
      "CQ-COM-009": "warning",
      "CQ-COM-010": "warning",
      "CQ-COM-011": "warning",
      "CQ-DST-001": "warning",
      "CQ-DST-003": "warning",
    };
    for (const rule of RULES) {
      expect(rule.severity, rule.id).toBe(expected[rule.id]);
      expect(rule, rule.id).not.toHaveProperty("level");
    }
    expect([...new Set(RULES.map((rule) => rule.severity))].sort()).toEqual([
      "error",
      "info",
      "warning",
    ]);
    expect(RULES_BY_ID["CQ-DST-002"]).toBeUndefined();
    expect(RULES_BY_ID["CQ-COM-003"]).toMatchObject({ kind: "objective", evidence: "editorial" });
    expect(RULES_BY_ID["CQ-COM-008"]).toMatchObject({
      kind: "suspect",
      severity: "info",
      evidence: "editorial",
    });
    expect(RULES_BY_ID["CQ-COM-009"]).toMatchObject({
      kind: "suspect",
      severity: "warning",
      evidence: "editorial",
    });
  });

  it("covers every expected surface set", () => {
    const bySurface = (surface: Surface): string[] =>
      RULES.filter((rule) => rule.surface === surface).map((rule) => rule.id);
    expect(bySurface("comment")).toEqual(EXPECTED_IDS.filter((id) => id.startsWith("CQ-COM-")));
    expect(bySurface("docstring")).toEqual(EXPECTED_IDS.filter((id) => id.startsWith("CQ-DST-")));
  });

  it("ships the built-in structural exclusion data", () => {
    expect(DEFAULT_EXCLUDED_PATH_GLOBS.length).toBeGreaterThan(0);
    expect(new Set(DEFAULT_EXCLUDED_PATH_GLOBS).size).toBe(DEFAULT_EXCLUDED_PATH_GLOBS.length);
    const joined = DEFAULT_EXCLUDED_PATH_GLOBS.join("\n");
    expect(joined).toContain("LICENSE");
    expect(joined).toContain("lock");
    expect(joined).toContain("vendor");
    expect(joined).toContain(".snap");
    expect(joined).toContain("min");

    expect(DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES).toEqual(
      expect.arrayContaining([
        expect.stringContaining("biome-ignore"),
        expect.stringContaining("@ts-expect-error"),
        expect.stringContaining("type: ignore"),
        expect.stringContaining("eslint-disable"),
        expect.stringContaining("noqa"),
        "#!",
        expect.stringContaining("go:build"),
      ]),
    );
  });
});
