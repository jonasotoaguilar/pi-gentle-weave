import { describe, expect, it } from "vitest";
import type { Finding } from "../../../lib/content-quality/detect/types.ts";
import {
  createContentQualityState,
  recordReported,
  resetContentQualityState,
  suppressionKey,
} from "../../../lib/content-quality/feedback/state.ts";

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

describe("content quality session state", () => {
  it("creates independent empty states", () => {
    const a = createContentQualityState();
    const b = createContentQualityState();
    expect(a.suppressedKeys.size).toBe(0);
    expect(a.reportedCount).toBe(0);
    recordReported(a, ["key-a"]);
    expect(b.suppressedKeys.has("key-a")).toBe(false);
    expect(b.reportedCount).toBe(0);
  });

  it("derives a stable hex suppression key for the same finding", () => {
    const key = suppressionKey(finding());
    expect(key).toMatch(/^[0-9a-f]+$/);
    expect(suppressionKey(finding())).toBe(key);
    // Whitespace and case differences in the matched text normalize to the same key.
    expect(
      suppressionKey(
        finding({
          match: "  CONST   retryCount = 3; ",
          evidence: "Assignment  statement in a comment",
        }),
      ),
    ).toBe(key);
  });

  it("changes the key when rule, surface, file, match, or evidence changes", () => {
    const key = suppressionKey(finding());
    expect(suppressionKey(finding({ ruleId: "CQ-COM-002" }))).not.toBe(key);
    expect(suppressionKey(finding({ surface: "docstring" }))).not.toBe(key);
    expect(suppressionKey(finding({ file: "src/other.ts" }))).not.toBe(key);
    expect(suppressionKey(finding({ match: "const retryCount = 4;" }))).not.toBe(key);
    expect(suppressionKey(finding({ evidence: "call statement in a comment" }))).not.toBe(key);
  });

  it("keys on the normalized source text: same flagged phrase in different content differs", () => {
    const a = finding({
      ruleId: "CQ-COM-005",
      match: "Now that",
      evidence: 'session phrase "Now that" narrates the session instead of describing the code',
      text: "now that retries are capped, the loop stays bounded.",
    });
    const b = finding({
      ruleId: "CQ-COM-005",
      match: "Now that",
      evidence: 'session phrase "Now that" narrates the session instead of describing the code',
      text: "now that caching exists, repeated reads stay cheap.",
    });
    expect(suppressionKey(a)).not.toBe(suppressionKey(b));
    // Case/whitespace normalization of the source text (and of match) keeps the key stable.
    expect(
      suppressionKey({
        ...a,
        text: "  NOW   THAT retries are capped, the loop stays bounded. ",
        match: "  NOW   THAT ",
      }),
    ).toBe(suppressionKey(a));
  });

  it("records reported keys and counts them, then reset clears keys and count", () => {
    const state = createContentQualityState();
    const key = suppressionKey(finding());
    recordReported(state, [key, suppressionKey(finding({ match: "save();" }))]);
    expect(state.suppressedKeys.has(key)).toBe(true);
    expect(state.reportedCount).toBe(2);

    resetContentQualityState(state);
    expect(state.suppressedKeys.size).toBe(0);
    expect(state.reportedCount).toBe(0);

    // After a reset the same finding can be reported (and counted) again.
    recordReported(state, [key]);
    expect(state.reportedCount).toBe(1);
    expect(state.suppressedKeys.has(key)).toBe(true);
  });

  it("keeps match and evidence in the key even when the source text is unchanged", () => {
    const a = finding({ text: "const x = 1;", match: "const x", evidence: "shape" });
    expect(suppressionKey({ ...a, match: "const  X" })).toBe(suppressionKey(a));
    expect(suppressionKey({ ...a, match: "let x" })).not.toBe(suppressionKey(a));
    expect(suppressionKey({ ...a, evidence: "other shape" })).not.toBe(suppressionKey(a));
  });
});
