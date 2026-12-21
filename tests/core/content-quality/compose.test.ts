import { describe, expect, it } from "vitest";
import type { Finding } from "../../../lib/content-quality/detect/types.ts";
import {
  CONTENT_QUALITY_HEADER,
  composeFeedback,
  orderFindings,
} from "../../../lib/content-quality/feedback/compose.ts";
import { RULES_BY_ID, type RuleDescriptor } from "../../../lib/content-quality/policy/catalog.ts";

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

/** Catalog copy with one rule's severity overridden (e.g. a future info rule). */
function rulesWithSeverity(ruleId: string, severity: RuleDescriptor["severity"]) {
  const base = RULES_BY_ID[ruleId];
  if (base === undefined) throw new Error(`unknown rule ${ruleId}`);
  return { ...RULES_BY_ID, [ruleId]: { ...base, severity } };
}

describe("composeFeedback", () => {
  it("renders the compact agent format: short header, severity label, no rule id, no footer", () => {
    const message = composeFeedback({ reported: [finding()] }, [finding()], RULES_BY_ID);
    expect(message).toBe(
      [
        "Comments — advisory, keep what applies.",
        "- error L12 Commented-out code: const retryCount = 3; Delete it; version history keeps the old code.",
      ].join("\n"),
    );
    expect(message).not.toContain("CQ-");
    expect(message).not.toContain("no reply");
    // Header (6 words) + blank + one finding line stays within ~45 words total.
    expect((message ?? "").trim().split(/\s+/).length).toBeLessThanOrEqual(45);
  });

  it("substitutes the placeholders a template uses and leaves no placeholder behind", () => {
    const message = composeFeedback({ reported: [finding()] }, [finding()], RULES_BY_ID);
    expect(message).toContain("const retryCount = 3;");
    expect(message).toContain(RULES_BY_ID["CQ-COM-001"]?.fix);
    expect(message).not.toContain("{match}");
    expect(message).not.toContain("{evidence}");
    expect(message).not.toContain("{fix}");
    expect(CONTENT_QUALITY_HEADER).toBe("Comments — advisory, keep what applies.");
  });

  it("includes the file path only when the message covers more than one file", () => {
    const single = composeFeedback({ reported: [finding()] }, [finding()], RULES_BY_ID);
    expect(single).toContain("- error L12 ");
    expect(single).not.toContain("src/retry.ts");

    const multi = [
      finding(),
      finding({ ruleId: "CQ-COM-004", file: "src/other.ts", startLine: 3 }),
    ];
    const message = composeFeedback({ reported: multi }, multi, RULES_BY_ID);
    expect(message).toContain("- error src/retry.ts:L12 ");
    expect(message).toMatch(/- (error|warning|info) src\/other\.ts:L3 /);
  });

  it("returns null when there are no findings", () => {
    expect(composeFeedback({ reported: [] }, [], RULES_BY_ID)).toBeNull();
    expect(composeFeedback({ reported: [] }, undefined, RULES_BY_ID)).toBeNull();
  });

  it("orders error before warning before info, with CQ-DST-001 first inside warning", () => {
    const rules = rulesWithSeverity("CQ-COM-002", "info");
    const findings = [
      finding({ ruleId: "CQ-COM-004", file: "a.ts", startLine: 1 }),
      finding({ ruleId: "CQ-COM-002", file: "a.ts", startLine: 2 }),
      finding({ ruleId: "CQ-DST-001", surface: "docstring", file: "z.ts", startLine: 99 }),
      finding({ ruleId: "CQ-COM-001", file: "m.ts", startLine: 50 }),
    ];
    expect(orderFindings(findings, rules).map((f) => f.ruleId)).toEqual([
      "CQ-COM-001",
      "CQ-DST-001",
      "CQ-COM-004",
      "CQ-COM-002",
    ]);
    const message = composeFeedback({ reported: findings }, findings, rules);
    const lines = (message ?? "").split("\n").filter((line) => line.startsWith("- "));
    expect(lines.map((line) => line.split(" ")[1])).toEqual([
      "error",
      "warning",
      "warning",
      "info",
    ]);
    expect(message).not.toContain("CQ-");
  });

  it("orders within a severity by file, then start line, then catalog order", () => {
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

    // Both warning rules at the same place: catalog order (COM-002 before COM-004) wins.
    const samePlace = [
      finding({ ruleId: "CQ-COM-004" }),
      finding({ ruleId: "CQ-COM-002", match: "banner", evidence: "banner separator" }),
    ];
    expect(orderFindings(samePlace).map((f) => f.ruleId)).toEqual(["CQ-COM-002", "CQ-COM-004"]);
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
        ruleId: "CQ-COM-004",
        file: "src/retry.ts",
        startLine: 3,
        match: "retry count value read from the current configuration store today",
        evidence: "comment tokens restate the adjacent statement",
      }),
    ];
    const message = composeFeedback({ reported: findings }, findings, RULES_BY_ID);
    const lines = (message ?? "").split("\n").filter((line) => line.startsWith("- "));
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.trim().split(/\s+/).length).toBeLessThanOrEqual(60);
      expect(line).toMatch(/^- (error|warning|info) (?:[^\s:]+:)?L\d+ /);
    }
    expect(message).not.toContain("CQ-");
  });

  it("renders an info stale-inline reminder with no placeholder left behind", () => {
    const info = finding({
      ruleId: "CQ-COM-008",
      startLine: 1,
      match: "Retries are capped at three because the server resets connections",
      evidence: 'symbol "fetchWithRetry" (L1)',
    });
    const message = composeFeedback({ reported: [info] }, [info], RULES_BY_ID);
    expect(message).toContain("- info L1 ");
    expect(message).toContain(
      'Comment in symbol "fetchWithRetry" (L1) unchanged beside changed code',
    );
    expect(message).toContain("verify it still matches");
    expect(message).not.toMatch(/\{(match|evidence|fix)\}/);
  });

  it("clamps a very long match/evidence to a 60-word line, keeping severity, location, fix and an ellipsis", () => {
    const longMatch = Array.from({ length: 80 }, (_, i) => `element${i}`).join(" ");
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
    expect(line).toContain("- error L12 ");
    expect(line).not.toContain("CQ-");
    expect(line).toContain(RULES_BY_ID["CQ-COM-001"]?.fix ?? "");
    expect(line).toContain("…");
    expect(line).toContain("element0");
  });
});
