import { describe, expect, it } from "vitest";
import {
  com002Detector,
  com003Detector,
  com005Detector,
} from "../../../lib/content-quality/detect/lexical.ts";
import type { DetectContext, Detector } from "../../../lib/content-quality/detect/types.ts";
import type { ContentItem } from "../../../lib/content-quality/extract/types.ts";
import {
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const profile = resolveProfile(defaultContentQualityConfig);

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
    ...(extra.subtype !== undefined || extra.location !== undefined || extra.context !== undefined
      ? {}
      : {}),
  };
}

function run(detector: Detector, items: ContentItem[], hunks: DetectContext["hunks"] = []) {
  return detector.detect({
    items,
    hunks,
    profile,
    fileExists: () => false,
  });
}

describe("CQ-COM-002 banner / attribution", () => {
  it("flags a banner separator and an author tag", () => {
    const findings = run(com002Detector, [
      item("comment", "----------------------------------------"),
      item("comment", "Author: Jane Doe"),
      item("comment", "@author jane"),
    ]);
    expect(findings.map((f) => f.match)).toEqual([
      "----------------------------------------",
      "Author: Jane Doe",
      "@author jane",
    ]);
    expect(findings[0]?.evidence).toContain("banner separator");
    expect(findings[1]?.evidence).toContain("author attribution");
  });

  it("does not flag license headers or a short dash run inside prose", () => {
    expect(
      run(com002Detector, [
        item("comment", "Copyright 2024 Acme Corp. Licensed under the MIT License."),
        item("comment", "Use -- as a separator in the middle of a sentence"),
      ]),
    ).toEqual([]);
  });
});

describe("CQ-COM-003 TODO without an issue reference", () => {
  it("flags a bare marker", () => {
    const findings = run(com003Detector, [item("comment", "TODO: handle empty input")]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ruleId: "CQ-COM-003", match: "TODO" });
    expect(findings[0]?.evidence).toContain("without an issue or bug reference");
  });

  it("accepts an issue number, a ticket key, and a URL, and flags an owner-only mention", () => {
    expect(
      run(com003Detector, [
        item("comment", "FIXME: see #42 for the details"),
        item("comment", "XXX: tracked as ABC-123 in the backlog"),
        item("comment", "TODO: https://example.com/issues/12"),
      ]),
    ).toEqual([]);
    // An owner mention alone is not an issue/bug reference.
    expect(run(com003Detector, [item("comment", "TODO(@jon): migrate the parser")])).toHaveLength(
      1,
    );
  });
});

describe("CQ-COM-005 session narration", () => {
  it("flags an opening change verb, a session phrase, and a step reference", () => {
    const a = run(com005Detector, [item("comment", "Changed the parser to reject empty tokens.")]);
    expect(a).toHaveLength(1);
    expect(a[0]?.match).toContain("Changed the parser");
    const b = run(com005Detector, [
      item("comment", "Now that retries exist, callers stay simple."),
    ]);
    expect(b).toHaveLength(1);
    expect(b[0]?.match.toLowerCase()).toContain("now that");
    const c = run(com005Detector, [item("comment", "Keep this ordering (step 2 of the rollout).")]);
    expect(c).toHaveLength(1);
    expect(c[0]?.evidence).toContain("step 2");
  });

  it("does not flag timeless phrasing or fixed-point arithmetic", () => {
    expect(
      run(com005Detector, [
        item("comment", "The cache is updated whenever the file changes on disk."),
        item("comment", "Fixed-point arithmetic keeps the rounding deterministic."),
        item("comment", "Retries are capped because the server resets idle connections."),
      ]),
    ).toEqual([]);
  });
});
