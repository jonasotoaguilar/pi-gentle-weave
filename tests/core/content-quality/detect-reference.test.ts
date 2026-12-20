import { describe, expect, it } from "vitest";
import { doc001Detector } from "../../../lib/content-quality/detect/reference.ts";
import type { ContentItem } from "../../../lib/content-quality/extract/types.ts";
import {
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

const profile = resolveProfile(defaultContentQualityConfig);

function docItem(file: string, text: string): ContentItem {
  return {
    surface: "docs",
    subtype: "unknown",
    text,
    normalized: text.toLowerCase(),
    location: { file, startLine: 1, endLine: 1 },
    context: { genre: "unknown" },
    change: { added: text },
    origin: { toolCallId: "c1", toolName: "write" },
    confidence: "structural",
  };
}

function run(file: string, text: string, existing: ReadonlySet<string>) {
  return doc001Detector.detect({
    items: [docItem(file, text)],
    hunks: [{ file, added: text, wholeFile: true }],
    profile,
    fileExists: (path) => existing.has(path),
  });
}

const GUIDE = "docs/guide.md";

describe("CQ-DOC-001 broken references", () => {
  it("flags a relative link whose resolved target is missing", () => {
    const text = "# Guide\n\nSee the [missing page](missing-target.md) now.\n";
    const findings = run(GUIDE, text, new Set());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ruleId: "CQ-DOC-001", match: "missing-target.md" });
    expect(findings[0]?.evidence).toContain("docs/missing-target.md");
    expect(findings[0]?.startLine).toBe(3);
  });

  it("resolves parent-relative links against the doc directory", () => {
    const text = "# Guide\n\nSee the [target](../shared/target.md) now.\n";
    expect(run(GUIDE, text, new Set(["shared/target.md"]))).toEqual([]);
    expect(run(GUIDE, text, new Set())).toHaveLength(1);
  });

  it("skips external, mailto, anchor-only, and placeholder targets", () => {
    const text = [
      "# Guide",
      "",
      "[web](https://example.com/page) and [mail](mailto:a@example.com) and [top](#top).",
      "A [template]({target}) link and a [filled]({name}) one.",
      "",
    ].join("\n");
    expect(run(GUIDE, text, new Set())).toEqual([]);
  });

  it("flags a backticked path reference that does not exist", () => {
    const text = "# Guide\n\nThe diagram lives in `assets/missing.png` today.\n";
    const findings = run(GUIDE, text, new Set());
    expect(findings.map((f) => f.match)).toEqual(["assets/missing.png"]);
    expect(findings[0]?.evidence).toContain("docs/assets/missing.png");
  });

  it("accepts existing backticked paths and ordinary code names in backticks", () => {
    const text = "# Guide\n\nCall `resolveProfile` and see `docs/target.md`.\n";
    expect(run(GUIDE, text, new Set(["docs/docs/target.md"]))).toEqual([]);
  });
});
