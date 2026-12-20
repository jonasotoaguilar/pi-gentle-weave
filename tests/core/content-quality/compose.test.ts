import { describe, expect, it } from "vitest";
import type { Finding } from "../../../lib/content-quality/detect/types.ts";
import {
  CONTENT_QUALITY_FOOTER,
  CONTENT_QUALITY_HEADER,
  composeFeedback,
  orderFindings,
} from "../../../lib/content-quality/feedback/compose.ts";
import { RULES_BY_ID } from "../../../lib/content-quality/policy/catalog.ts";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    ruleId: "CQ-COM-001",
    surface: "comment",
    file: "src/retry.ts",
    startLine: 12,
    endLine: 12,
    match: "const retryCount = 3;",
    evidence: "assignment statement in a comment",
    ...overrides,
  };
}

function ruleIdsOf(message: string): string[] {
  return message
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => /\((CQ-[^)]+)\)/.exec(line)?.[1] ?? "");
}

describe("composeFeedback", () => {
  it("renders the exact binding format with catalog substitution", () => {
    const message = composeFeedback({ reported: [finding()] }, [finding()], RULES_BY_ID);
    expect(message).toBe(
      [
        "Content quality — non-blocking, act only where it helps.",
        "",
        "- src/retry.ts:L12 (CQ-COM-001): This comment has the shape of code ('const retryCount = 3;') (assignment statement in a comment). Remove the commented-out code; version history keeps the old code.",
        "",
        "Keep anything you judged useful; no reply needed.",
      ].join("\n"),
    );
  });

  it("substitutes match, evidence and fix and leaves no placeholder behind", () => {
    const message = composeFeedback({ reported: [finding()] }, [finding()], RULES_BY_ID);
    expect(message).toContain("const retryCount = 3;");
    expect(message).toContain("assignment statement in a comment");
    expect(message).toContain(RULES_BY_ID["CQ-COM-001"]?.fix);
    expect(message).not.toContain("{match}");
    expect(message).not.toContain("{evidence}");
    expect(message).not.toContain("{fix}");
    expect(CONTENT_QUALITY_HEADER).toBe("Content quality — non-blocking, act only where it helps.");
    expect(CONTENT_QUALITY_FOOTER).toBe("Keep anything you judged useful; no reply needed.");
  });

  it("returns null when there are no findings", () => {
    expect(composeFeedback({ reported: [] }, [], RULES_BY_ID)).toBeNull();
    expect(composeFeedback({ reported: [] }, undefined, RULES_BY_ID)).toBeNull();
  });

  it("orders objective before suspect before preference, with CQ-DST-001 first among suspects", () => {
    const findings = [
      finding({ ruleId: "CQ-UI-005", surface: "ui.copy", file: "a.ts", startLine: 1 }),
      finding({ ruleId: "CQ-COM-003", file: "a.ts", startLine: 2 }),
      finding({ ruleId: "CQ-DST-001", surface: "docstring", file: "z.ts", startLine: 99 }),
      finding({ ruleId: "CQ-COM-001", file: "m.ts", startLine: 50 }),
    ];
    expect(orderFindings(findings).map((f) => f.ruleId)).toEqual([
      "CQ-COM-001",
      "CQ-DST-001",
      "CQ-COM-003",
      "CQ-UI-005",
    ]);
    const message = composeFeedback({ reported: findings }, findings, RULES_BY_ID);
    expect(ruleIdsOf(message ?? "")).toEqual([
      "CQ-COM-001",
      "CQ-DST-001",
      "CQ-COM-003",
      "CQ-UI-005",
    ]);
  });

  it("orders within a tier by file, then start line, then catalog order", () => {
    const byFileLine = [
      finding({ file: "b.ts", startLine: 1 }),
      finding({ file: "a.ts", startLine: 9 }),
      finding({ file: "a.ts", startLine: 3 }),
    ];
    expect(orderFindings(byFileLine).map((f) => `${f.file}:${f.startLine}`)).toEqual([
      "a.ts:3",
      "a.ts:9",
      "b.ts:1",
    ]);

    const samePlace = [
      finding({ ruleId: "CQ-COM-002", match: "banner", evidence: "banner separator" }),
      finding({ ruleId: "CQ-COM-001" }),
    ];
    expect(orderFindings(samePlace).map((f) => f.ruleId)).toEqual(["CQ-COM-001", "CQ-COM-002"]);
  });

  it("keeps every finding line within about 60 words", () => {
    const findings = [
      finding(),
      finding({
        ruleId: "CQ-DST-001",
        surface: "docstring",
        file: "src/attempts.ts",
        startLine: 40,
        match: "Returns how many tries were made before giving up on the operation entirely today",
        evidence:
          'docstring is unchanged while code identifiers changed (added: "totalAttempts"; removed: "count")',
      }),
      finding({
        ruleId: "CQ-DOC-002",
        surface: "docs",
        file: "docs/guide.md",
        startLine: 3,
        match: "Retry policy paragraph that clients must follow after each failed attempt",
        evidence: "paragraph is similar to docs/notes.md (similarity 0.82 over shared wording)",
      }),
    ];
    const message = composeFeedback({ reported: findings }, findings, RULES_BY_ID);
    const lines = (message ?? "").split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.trim().split(/\s+/).length).toBeLessThanOrEqual(60);
      expect(line).toContain("(");
    }
  });

  it("clamps a very long match/evidence to a 60-word line, keeping id, location, fix and an ellipsis", () => {
    const longMatch = Array.from({ length: 40 }, (_, i) => `element${i}`).join(" ");
    const longEvidence = Array.from({ length: 25 }, (_, i) => `detail${i}`).join(" ");
    const message = composeFeedback(
      { reported: [finding({ match: longMatch, evidence: longEvidence })] },
      [finding({ match: longMatch, evidence: longEvidence })],
      RULES_BY_ID,
    );
    const lines = (message ?? "").split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(1);
    const line = lines[0] ?? "";
    expect(line.trim().split(/\s+/).length).toBeLessThanOrEqual(60);
    expect(line).toContain("- src/retry.ts:L12 (CQ-COM-001):");
    expect(line).toContain(RULES_BY_ID["CQ-COM-001"]?.fix ?? "");
    expect(line).toContain("…");
    expect(line).toContain("element0");
  });
});
