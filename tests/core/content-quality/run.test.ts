import { describe, expect, it } from "vitest";
import { createContentQualityState } from "../../../lib/content-quality/feedback/state.ts";
import {
  type ContentQualityConfig,
  type ContentQualityProfile,
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";
import type { ContentQualityDeps, FeedbackPlan } from "../../../lib/content-quality/run.ts";
import { evaluateToolResult, resetContentQualityState } from "../../../lib/content-quality/run.ts";

const deps: ContentQualityDeps = {
  fileExists: () => false,
  readFile: () => null,
};

function profileWith(patch: Partial<ContentQualityConfig>): ContentQualityProfile {
  return resolveProfile({ ...defaultContentQualityConfig, ...patch });
}

const defaultProfile = resolveProfile(defaultContentQualityConfig);

function writeEvent(content: string, file = "src/retry.ts", toolCallId = "call-1") {
  return {
    toolName: "write",
    input: { path: file, content },
    isError: false,
    toolCallId,
  };
}

function badComments(count: number, residue = ""): string {
  const lines: string[] = [];
  for (let n = 1; n <= count; n++) lines.push(`// const retryCount${residue}${n} = ${n};`);
  lines.push("export const done = true;", "");
  return lines.join("\n");
}

describe("evaluateToolResult", () => {
  it("reports a bad comment on a successful write and updates session state", () => {
    const state = createContentQualityState();
    const plan = evaluateToolResult(
      writeEvent("// const retryCount = 3;\nexport const total = retryCount;\n"),
      state,
      defaultProfile,
      deps,
    );
    expect(plan.message).toContain("Content quality — non-blocking, act only where it helps.");
    expect(plan.message).toContain("(CQ-COM-001)");
    expect(plan.reported.some((f) => f.ruleId === "CQ-COM-001")).toBe(true);
    expect(state.reportedCount).toBe(plan.reported.length);
    expect(state.suppressedKeys.size).toBe(plan.reported.length);
  });

  it("suppresses an identical write, then reports changed text again", () => {
    const state = createContentQualityState();
    const first = evaluateToolResult(
      writeEvent("// const retryCount = 3;\nexport const total = retryCount;\n"),
      state,
      defaultProfile,
      deps,
    );
    expect(first.message).not.toBeNull();
    const countAfterFirst = state.reportedCount;

    const again = evaluateToolResult(
      writeEvent(
        "// const retryCount = 3;\nexport const total = retryCount;\n",
        "src/retry.ts",
        "call-2",
      ),
      state,
      defaultProfile,
      deps,
    );
    expect(again).toEqual({ message: null, reported: [], dropped: 0 });
    expect(state.reportedCount).toBe(countAfterFirst);

    const changed = evaluateToolResult(
      writeEvent(
        "// const retryLimit = 5;\nexport const total = retryLimit;\n",
        "src/retry.ts",
        "call-3",
      ),
      state,
      defaultProfile,
      deps,
    );
    expect(changed.message).toContain("(CQ-COM-001)");
    expect(changed.reported.length).toBeGreaterThan(0);
    expect(state.reportedCount).toBeGreaterThan(countAfterFirst);
  });

  it("applies the per-call cap and counts the excess as dropped", () => {
    const state = createContentQualityState();
    const plan = evaluateToolResult(writeEvent(badComments(5)), state, defaultProfile, deps);
    expect(plan.reported).toHaveLength(defaultProfile.maxFindingsPerToolCall);
    expect(plan.dropped).toBeGreaterThanOrEqual(1);
    const findingLines = (plan.message ?? "").split("\n").filter((l) => l.startsWith("- "));
    expect(findingLines).toHaveLength(defaultProfile.maxFindingsPerToolCall);
    expect(state.reportedCount).toBe(plan.reported.length);
  });

  it("applies the per-session cap across calls and counts the excess as dropped", () => {
    const profile = profileWith({ maxFindingsPerSession: 4 });
    const state = createContentQualityState();
    const first = evaluateToolResult(
      writeEvent(badComments(5, "A"), "src/a.ts", "s-1"),
      state,
      profile,
      deps,
    );
    expect(first.reported).toHaveLength(3);
    expect(state.reportedCount).toBe(3);

    const second = evaluateToolResult(
      writeEvent(badComments(5, "B"), "src/b.ts", "s-2"),
      state,
      profile,
      deps,
    );
    expect(second.reported).toHaveLength(1);
    expect(second.dropped).toBeGreaterThanOrEqual(1);
    expect(state.reportedCount).toBe(4);

    const third = evaluateToolResult(
      writeEvent(badComments(3, "C"), "src/c.ts", "s-3"),
      state,
      profile,
      deps,
    );
    expect(third.message).toBeNull();
    expect(third.reported).toEqual([]);
    expect(third.dropped).toBeGreaterThanOrEqual(1);
    expect(state.reportedCount).toBe(4);
  });

  it("skips changed text over maxContentBytesPerCall instead of truncating", () => {
    const profile = profileWith({ maxContentBytesPerCall: 8 });
    const state = createContentQualityState();
    const plan: FeedbackPlan = evaluateToolResult(
      writeEvent("// const retryCount = 3;\nexport const total = retryCount;\n"),
      state,
      profile,
      deps,
    );
    expect(plan).toEqual({ message: null, reported: [], dropped: 0 });
    expect(state.reportedCount).toBe(0);
    expect(state.suppressedKeys.size).toBe(0);
  });

  it("reports nothing for error results, disabled profiles, and unsupported tools", () => {
    const content = "// const retryCount = 3;\nexport const total = retryCount;\n";
    const state = createContentQualityState();

    const errored = evaluateToolResult(
      { ...writeEvent(content), isError: true },
      state,
      defaultProfile,
      deps,
    );
    expect(errored).toEqual({ message: null, reported: [], dropped: 0 });

    const disabled = evaluateToolResult(
      writeEvent(content),
      state,
      { ...defaultProfile, enabled: false },
      deps,
    );
    expect(disabled).toEqual({ message: null, reported: [], dropped: 0 });

    for (const toolName of ["read", "bash", "codemode"]) {
      const plan = evaluateToolResult(
        { toolName, input: { path: "src/retry.ts", content }, isError: false, toolCallId: "x-1" },
        state,
        defaultProfile,
        deps,
      );
      expect(plan).toEqual({ message: null, reported: [], dropped: 0 });
    }
    expect(state.reportedCount).toBe(0);
  });

  it("reports a stale docstring (CQ-DST-001) for an edit hunk", () => {
    const oldText =
      "/**\n * Returns how many tries were made before giving up.\n */\nexport function attemptCount(): number {\n  const count = readAttempts();\n  return count;\n}\n";
    const newText =
      "/**\n * Returns how many tries were made before giving up.\n */\nexport function attemptCount(): number {\n  const totalAttempts = readAttempts();\n  return totalAttempts;\n}\n";
    const state = createContentQualityState();
    const plan = evaluateToolResult(
      {
        toolName: "edit",
        input: { path: "src/attempts.ts", edits: [{ oldText, newText }] },
        isError: false,
        toolCallId: "edit-1",
      },
      state,
      defaultProfile,
      deps,
    );
    expect(plan.reported.some((f) => f.ruleId === "CQ-DST-001")).toBe(true);
    expect(plan.message).toContain("(CQ-DST-001)");
  });

  it("reports a rule only when enabled in the profile", () => {
    const content = "// const retryCount = 3;\nexport const total = retryCount;\n";
    const offState = createContentQualityState();
    const offProfile = profileWith({ rules: { "CQ-COM-001": "off" } });
    const offPlan = evaluateToolResult(
      writeEvent(content, "src/retry.ts", "off-1"),
      offState,
      offProfile,
      deps,
    );
    expect(offPlan.reported.some((f) => f.ruleId === "CQ-COM-001")).toBe(false);

    const onState = createContentQualityState();
    const onPlan = evaluateToolResult(
      writeEvent(content, "src/retry.ts", "on-1"),
      onState,
      defaultProfile,
      deps,
    );
    expect(onPlan.reported.some((f) => f.ruleId === "CQ-COM-001")).toBe(true);
    expect(onPlan.message).toContain("(CQ-COM-001)");
  });

  it("re-enables reporting after a session reset", () => {
    const state = createContentQualityState();
    const content = "// const retryCount = 3;\nexport const total = retryCount;\n";
    const first = evaluateToolResult(writeEvent(content), state, defaultProfile, deps);
    expect(first.message).not.toBeNull();

    const suppressed = evaluateToolResult(
      writeEvent(content, "src/retry.ts", "call-2"),
      state,
      defaultProfile,
      deps,
    );
    expect(suppressed.message).toBeNull();

    resetContentQualityState(state);
    expect(state.reportedCount).toBe(0);
    expect(state.suppressedKeys.size).toBe(0);

    const again = evaluateToolResult(
      writeEvent(content, "src/retry.ts", "call-3"),
      state,
      defaultProfile,
      deps,
    );
    expect(again.message).toContain("(CQ-COM-001)");
  });

  it("reports changed wording that shares the same flagged phrase a second time", () => {
    const state = createContentQualityState();
    const first = evaluateToolResult(
      writeEvent(
        "// Now that retries are capped, the loop stays bounded.\nexport const done = true;\n",
        "src/retry.ts",
        "phrase-1",
      ),
      state,
      defaultProfile,
      deps,
    );
    expect(first.reported.some((f) => f.ruleId === "CQ-COM-005")).toBe(true);

    const second = evaluateToolResult(
      writeEvent(
        "// Now that caching exists, repeated reads stay cheap.\nexport const done = true;\n",
        "src/retry.ts",
        "phrase-2",
      ),
      state,
      defaultProfile,
      deps,
    );
    expect(second.reported.some((f) => f.ruleId === "CQ-COM-005")).toBe(true);
    expect(second.message).toContain("(CQ-COM-005)");
  });

  it("reports an identical finding twice in one call only once", () => {
    const state = createContentQualityState();
    const content = [
      "// const retryCount = 3;",
      "export const a = retryCount;",
      "// const retryCount = 3;",
      "export const b = retryCount;",
      "",
    ].join("\n");
    const plan = evaluateToolResult(
      writeEvent(content, "src/retry.ts", "dup-1"),
      state,
      defaultProfile,
      deps,
    );
    const matching = plan.reported.filter((f) => f.ruleId === "CQ-COM-001");
    expect(matching).toHaveLength(1);
    const lines = (plan.message ?? "").split("\n").filter((l) => l.includes("(CQ-COM-001)"));
    expect(lines).toHaveLength(1);
  });

  it("reports nothing for Markdown files (docs are out of scope)", () => {
    const state = createContentQualityState();
    const plan = evaluateToolResult(
      writeEvent(
        "# Guide\n\nChanged the parser to reject empty tokens.\n",
        "docs/guide.md",
        "docs-1",
      ),
      state,
      defaultProfile,
      deps,
    );
    expect(plan.message).toBeNull();
    expect(plan.reported).toEqual([]);
  });

  it("reports nothing for clean content", () => {
    const state = createContentQualityState();
    const plan = evaluateToolResult(
      writeEvent(
        "// Retries are capped because the server resets idle connections.\nexport const total = 3;\n",
      ),
      state,
      defaultProfile,
      deps,
    );
    expect(plan).toEqual({ message: null, reported: [], dropped: 0 });
    expect(state.reportedCount).toBe(0);
  });

  it("never throws for malformed events, state, profile, or deps", () => {
    const state = createContentQualityState();
    const empty = { message: null, reported: [], dropped: 0 };
    type Event = Parameters<typeof evaluateToolResult>[0];
    const malformedEvents = [
      null,
      undefined,
      {},
      { toolName: 42, input: null, isError: false, toolCallId: "m-1" },
      { toolName: "write", input: null, isError: false, toolCallId: "m-2" },
      { toolName: "write", input: { path: 42, content: 7 }, isError: false, toolCallId: "m-3" },
      { toolName: "write", input: { path: "src/x.ts" }, isError: false, toolCallId: "m-4" },
    ];
    for (const event of malformedEvents) {
      expect(evaluateToolResult(event as unknown as Event, state, defaultProfile, deps)).toEqual(
        empty,
      );
    }
    type StateArg = Parameters<typeof evaluateToolResult>[1];
    expect(
      evaluateToolResult(
        writeEvent("// const x = 1;\n"),
        null as unknown as StateArg,
        defaultProfile,
        deps,
      ),
    ).toEqual(empty);
    type DepsArg = Parameters<typeof evaluateToolResult>[3];
    const noDeps = evaluateToolResult(
      writeEvent("// const retryCount = 3;\n"),
      createContentQualityState(),
      defaultProfile,
      undefined as unknown as DepsArg,
    );
    // Missing deps abstain from file reads but never crash the evaluation.
    expect(noDeps.message === null || typeof noDeps.message === "string").toBe(true);
    expect(state.reportedCount).toBe(0);
  });
});
