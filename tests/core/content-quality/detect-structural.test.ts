import { describe, expect, it } from "vitest";
import { com001Detector } from "../../../lib/content-quality/detect/structural.ts";
import type { DetectContext } from "../../../lib/content-quality/detect/types.ts";
import type { ContentItem } from "../../../lib/content-quality/extract/types.ts";
import {
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const profile = resolveProfile({ ...defaultContentQualityConfig, enabled: true });

function item(
  surface: ContentItem["surface"],
  text: string,
  extra: Partial<ContentItem> = {},
): ContentItem {
  return {
    surface,
    subtype: extra.subtype ?? "test",
    text,
    normalized: text.toLowerCase(),
    location: extra.location ?? { file: "a.ts", startLine: 1, endLine: 1 },
    context: extra.context ?? {},
    change: { added: text },
    origin: { toolCallId: "c1", toolName: "write" },
    confidence: "structural",
  };
}

type CtxOverrides = Partial<DetectContext>;

function run(detector: typeof com001Detector, items: ContentItem[], overrides: CtxOverrides = {}) {
  return detector.detect({
    items,
    hunks: overrides.hunks ?? [],
    profile,
    fileExists: () => false,
    ...(overrides.readFile !== undefined ? { readFile: overrides.readFile } : {}),
  });
}

describe("CQ-COM-001 commented-out code", () => {
  it("flags assignment, call, and brace shapes", () => {
    expect(
      run(com001Detector, [item("comment", "const retryCount = 3;")]).map((f) => f.match),
    ).toEqual(["const retryCount = 3;"]);
    expect(run(com001Detector, [item("comment", "const value = computeValue();")])).toHaveLength(1);
    expect(run(com001Detector, [item("comment", "const value = computeValue()")])).toHaveLength(1);
    expect(run(com001Detector, [item("comment", "fetchUser(id);")])[0]?.evidence).toContain(
      "call statement",
    );
    expect(run(com001Detector, [item("comment", "save({ retry: true });")])[0]?.evidence).toContain(
      "call statement",
    );
    expect(run(com001Detector, [item("comment", "if (ready) { save(); }")])[0]?.evidence).toContain(
      "brace block",
    );
  });

  it("does not flag JSDoc inline tags or backticked spans in prose", () => {
    expect(
      run(com001Detector, [
        item("comment", "See {@link fetchUser} for the default retry behaviour."),
        item("comment", "The value comes from {@linkcode computeRetry} in the loop."),
        item("comment", "Roles are documented at {@linkplain ROLE_TABLE} below."),
        item("comment", "Use `const retry = computeRetry();` when the cache is cold."),
        item("comment", "`fetchUser(id);` is the call used for every attempt."),
        item("comment", "Returns `{ enabled: true, retries: 3 }` for the default profile."),
      ]),
    ).toEqual([]);
  });

  it("does not flag shape prose, diagram lines, or prose assignments", () => {
    expect(
      run(com001Detector, [
        item("comment", "The options object { enabled: true, retries: 3 } controls startup."),
        item("comment", "{\n  visibleWidth(text) -> display columns of `text`\n}"),
        item("comment", 'const ROLE = { FRAME: "border", TITLE: "customMessageLabel",'),
        item("comment", "const limit = 3 seconds by default"),
      ]),
    ).toEqual([]);
  });

  it("does not flag shell prose with a parenthetical or a usage signature, but flags real shell commands", () => {
    const shell = (text: string) =>
      item("comment", text, { location: { file: "a.sh", startLine: 1, endLine: 1 } });
    expect(
      run(com001Detector, [
        shell("Everything (scratch repos, agent dir, plans, logs) lives under one fresh"),
        shell("check <name> <condition...>"),
        shell("run_print <cwd> <mode> <plan> <log> <out> <prompt> [targetdir]"),
      ]),
    ).toEqual([]);
    expect(run(com001Detector, [shell("echo hi")])).toHaveLength(1);
    expect(run(com001Detector, [shell('git commit -m "x"')])).toHaveLength(1);
  });

  it("does not flag prose comments or code examples in docstrings", () => {
    expect(
      run(com001Detector, [
        item("comment", "Retries are capped because the server resets idle connections"),
        item("comment", "Set the timeout to 30 seconds for slow networks"),
      ]),
    ).toEqual([]);
    expect(
      run(com001Detector, [
        item("docstring", "Example:\n\nconst value = compute();\nvalue.save();", {
          subtype: "doc-block",
        }),
      ]),
    ).toEqual([]);
  });
});
