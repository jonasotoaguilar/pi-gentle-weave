import { describe, expect, it } from "vitest";
import { parseMarkdown } from "../../../lib/content-quality/extract/docs.ts";

const SOURCE = [
  "# Title heading",
  "",
  "Intro paragraph about the topic.",
  "It spans two lines.",
  "",
  "## Usage section",
  "",
  "- first list item",
  "- second list item",
  "",
  "```md",
  "[hidden](missing-inside-fence.md)",
  "fenced code paragraph",
  "```",
  "",
  "See [the guide](guide.md) and [missing](nope.md) and [web](https://example.com/x).",
  "",
].join("\n");

describe("markdown structure", () => {
  it("extracts headings with levels and lines", () => {
    const doc = parseMarkdown("docs/readme.md", SOURCE, () => true);
    expect(doc.headings).toEqual([
      { level: 1, text: "Title heading", line: 1 },
      { level: 2, text: "Usage section", line: 6 },
    ]);
  });

  it("extracts paragraphs outside code fences", () => {
    const doc = parseMarkdown("docs/readme.md", SOURCE, () => true);
    const texts = doc.paragraphs.map((p) => p.text);
    expect(texts[0]).toContain("Intro paragraph about the topic.");
    expect(doc.paragraphs[0]).toMatchObject({ startLine: 3, endLine: 4 });
    expect(texts.join("\n")).not.toContain("fenced code paragraph");
    expect(texts.join("\n")).not.toContain("hidden");
  });

  it("resolves relative links with the exists callback, skipping fences and externals", () => {
    const existing = new Set(["docs/guide.md"]);
    const doc = parseMarkdown("docs/readme.md", SOURCE, (p) => existing.has(p));
    expect(doc.links).toEqual([
      { text: "the guide", target: "guide.md", line: 16, exists: true, external: false },
      { text: "missing", target: "nope.md", line: 16, exists: false, external: false },
      { text: "web", target: "https://example.com/x", line: 16, exists: true, external: true },
    ]);
  });

  it("derives genre hints from path and headings", () => {
    const always = () => true;
    expect(parseMarkdown("docs/adr/0007-use-lexers.md", "# ADR\n", always).genre).toBe("adr");
    expect(parseMarkdown("docs/reference/api.md", "# API\n", always).genre).toBe("reference");
    expect(parseMarkdown("docs/how-to/deploy.md", "# Deploy\n", always).genre).toBe("how-to");
    expect(parseMarkdown("docs/tutorials/intro.md", "# Intro\n", always).genre).toBe("tutorial");
    expect(parseMarkdown("docs/concepts.md", "# Explanation of caching\n", always).genre).toBe(
      "explanation",
    );
    expect(parseMarkdown("docs/random.md", "# Random\n", always).genre).toBe("unknown");
  });

  it("reports ADR structural fields", () => {
    const adr = [
      "# 7. Use lexers for extraction",
      "",
      "Status: Accepted",
      "",
      "## Decision",
      "",
      "We will use lexical scanning.",
      "",
      "## Consequences",
      "",
      "Scanning stays cheap.",
      "",
    ].join("\n");
    const doc = parseMarkdown("docs/adr/0007-use-lexers.md", adr, () => true);
    expect(doc.adr).toMatchObject({
      hasStatusField: true,
      status: "Accepted",
      decisionHeadingCount: 1,
      numberedFilename: true,
    });

    const missing = parseMarkdown("docs/adr/plain-name.md", "# Title\n\nBody text.\n", () => true);
    expect(missing.adr).toMatchObject({
      hasStatusField: false,
      decisionHeadingCount: 0,
      numberedFilename: false,
    });
  });
});
