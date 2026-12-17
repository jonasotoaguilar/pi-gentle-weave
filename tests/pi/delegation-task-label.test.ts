import { describe, expect, it } from "vitest";
import { delegationTaskLabel } from "../../lib/delegation.ts";

describe("delegation task labels", () => {
  it("prefers a short explicit label and falls back to the assigned task prompt", () => {
    expect(
      delegationTaskLabel({
        label: "Probe refactor",
        task: "Spec: odd/tasks/other.md, T9\nIgnore this",
      }),
    ).toBe("Probe refactor");
    expect(delegationTaskLabel({ task: "Spec: odd/tasks/foo.md, T2, S3-S4\nRun tests" })).toBe(
      "T2 · foo",
    );
    expect(delegationTaskLabel({ task: "Fix the parser\nDetails here" })).toBe("Fix the parser");
    expect(delegationTaskLabel({ task: "   " })).toBeNull();
  });
});
