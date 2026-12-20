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
  "CQ-DST-001",
  "CQ-DST-002",
  "CQ-DST-003",
  "CQ-UI-001",
  "CQ-UI-002",
  "CQ-UI-003",
  "CQ-UI-004",
  "CQ-UI-005",
  "CQ-UI-006",
  "CQ-CLI-001",
  "CQ-CLI-002",
  "CQ-CLI-003",
  "CQ-TOOL-001",
  "CQ-TOOL-002",
  "CQ-TOOL-003",
  "CQ-DOC-001",
  "CQ-DOC-002",
  "CQ-DOC-003",
  "CQ-DOC-004",
] as const;

const SURFACE_PREFIX: Record<Surface, string> = {
  comment: "CQ-COM",
  docstring: "CQ-DST",
  "ui.copy": "CQ-UI",
  "cli.text": "CQ-CLI",
  "agent.tool": "CQ-TOOL",
  docs: "CQ-DOC",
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
  expect(rule.message, rule.id).not.toMatch(/CQ-(COM|DST|UI|CLI|TOOL|DOC)-\d{3}/);
  expect(rule.message, rule.id).toContain("{evidence}");
  expect(rule.message, rule.id).toContain("{fix}");
  const words = rule.message.toLowerCase().split(/[^a-z]+/);
  for (const blame of BLAME_WORDS) {
    expect(words, `${rule.id} message avoids blame word "${blame}"`).not.toContain(blame);
  }
}

describe("content quality rule catalog", () => {
  it("ships exactly the 26 v1 rules with unique well-formed ids", () => {
    expect(CQ_RULE_IDS).toEqual([...EXPECTED_IDS]);
    expect(RULES.map((rule) => rule.id)).toEqual([...EXPECTED_IDS]);
    expect(new Set(RULES.map((rule) => rule.id)).size).toBe(26);
    for (const rule of RULES) {
      expect(rule.id).toMatch(/^CQ-(COM|DST|UI|CLI|TOOL|DOC)-\d{3}$/);
      expect(rule.id.startsWith(`${SURFACE_PREFIX[rule.surface]}-`), rule.id).toBe(true);
      expect(RULES_BY_ID[rule.id]).toBe(rule);
      expectWellFormed(rule);
    }
  });

  it("uses only valid surfaces, kinds, levels, evidence tiers and detector strategies", () => {
    const surfaces: Surface[] = [
      "comment",
      "docstring",
      "ui.copy",
      "cli.text",
      "agent.tool",
      "docs",
    ];
    for (const rule of RULES) {
      expect(surfaces, rule.id).toContain(rule.surface);
      expect(["objective", "suspect", "preference"], rule.id).toContain(rule.kind);
      expect(["off", "note", "review"], rule.id).toContain(rule.level);
      expect(["experimental", "guidance", "editorial"], rule.id).toContain(rule.evidence);
      expect(
        ["lexical", "structural", "relational", "consistency", "reference"],
        rule.id,
      ).toContain(rule.detector.strategy);
      expect(rule.detector.params, rule.id).toBeTypeOf("object");
      expect(Array.isArray(rule.excludes), rule.id).toBe(true);
    }
  });

  it("defaults objective and suspect rules to review and preference rules to off", () => {
    for (const rule of RULES) {
      if (rule.kind === "preference") expect(rule.level, rule.id).toBe("off");
      else expect(rule.level, rule.id).toBe("review");
    }
    expect(RULES.filter((rule) => rule.kind === "preference").map((rule) => rule.id)).toEqual([
      "CQ-UI-005",
      "CQ-UI-006",
    ]);
  });

  it("covers every expected surface set", () => {
    const bySurface = (surface: Surface): string[] =>
      RULES.filter((rule) => rule.surface === surface).map((rule) => rule.id);
    expect(bySurface("comment")).toEqual(EXPECTED_IDS.filter((id) => id.startsWith("CQ-COM-")));
    expect(bySurface("docstring")).toEqual(EXPECTED_IDS.filter((id) => id.startsWith("CQ-DST-")));
    expect(bySurface("ui.copy")).toEqual(EXPECTED_IDS.filter((id) => id.startsWith("CQ-UI-")));
    expect(bySurface("cli.text")).toEqual(EXPECTED_IDS.filter((id) => id.startsWith("CQ-CLI-")));
    expect(bySurface("agent.tool")).toEqual(EXPECTED_IDS.filter((id) => id.startsWith("CQ-TOOL-")));
    expect(bySurface("docs")).toEqual(EXPECTED_IDS.filter((id) => id.startsWith("CQ-DOC-")));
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
