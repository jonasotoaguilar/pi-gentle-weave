import { describe, expect, it } from "vitest";
import {
  hasRiskTrailer,
  missingDescriptionSections,
  parseDescriptionSections,
  parseTrailerBlock,
  reflowParagraphs,
  stripRiskTrailer,
  wrappedParagraphSections,
} from "../../../lib/chained-pr/description.ts";

describe("parseDescriptionSections", () => {
  it("parses plain `What and why:` / `How it was tested:` sections from a commit body", () => {
    const body = [
      "What and why:",
      "Add automatic session expiration to prevent users from",
      "keeping invalid sessions active indefinitely.",
      "",
      "- Implement refresh token rotation.",
      "- Handle expired sessions gracefully.",
      "",
      "How it was tested:",
      "Tested on Linux (CachyOS), Node.js 24.",
      "",
      "- npm test — passed (42 tests).",
    ].join("\n");
    expect(parseDescriptionSections(body)).toEqual({
      whatAndWhy:
        "Add automatic session expiration to prevent users from\nkeeping invalid sessions active indefinitely.\n\n- Implement refresh token rotation.\n- Handle expired sessions gracefully.",
      howItWasTested: "Tested on Linux (CachyOS), Node.js 24.\n\n- npm test — passed (42 tests).",
    });
    expect(missingDescriptionSections(body)).toEqual([]);
  });

  it("accepts markdown headings, bold markers, and case-insensitive names", () => {
    const body = [
      "## WHAT AND WHY",
      "Because reasons.",
      "",
      "**How it was tested:**",
      "Ran the tests.",
      "",
      "**what and why**: duplicate reset wins for the first section",
    ].join("\n");
    const parsed = parseDescriptionSections(body);
    expect(parsed.howItWasTested).toBe("Ran the tests.");
    expect(parsed.whatAndWhy).toBe("duplicate reset wins for the first section");
  });

  it("supports `**Name**` headings and heading levels 1-6", () => {
    const body = "# **What and why**\nWhy.\n\n###### **How it was tested**\nHow.";
    expect(parseDescriptionSections(body)).toEqual({
      whatAndWhy: "Why.",
      howItWasTested: "How.",
    });
  });

  it("accepts content on the same line after the colon", () => {
    const body = "What and why: Because inline.\n\nHow it was tested: By running tests.";
    expect(parseDescriptionSections(body)).toEqual({
      whatAndWhy: "Because inline.",
      howItWasTested: "By running tests.",
    });
  });

  it("ends a section at the next markdown heading", () => {
    const body = [
      "## What and why",
      "Why this.",
      "",
      "## Notes",
      "Not part of the section.",
      "",
      "## How it was tested",
      "Tested.",
    ].join("\n");
    expect(parseDescriptionSections(body)).toEqual({
      whatAndWhy: "Why this.",
      howItWasTested: "Tested.",
    });
  });

  it("ignores prose before the first recognized heading", () => {
    const body = "Some preamble.\nMore preamble.\n\nWhat and why:\nWhy.";
    expect(parseDescriptionSections(body).whatAndWhy).toBe("Why.");
    expect(parseDescriptionSections(body).howItWasTested).toBeNull();
  });

  it("does not recognize mentions that are not section lines", () => {
    expect(
      parseDescriptionSections("The What and why section is required.\n").whatAndWhy,
    ).toBeNull();
    expect(parseDescriptionSections("What and why is important here\n").whatAndWhy).toBeNull();
    expect(
      parseDescriptionSections("What and why does this do?\nBecause.\n").whatAndWhy,
    ).toBeNull();
  });

  it("trims surrounding blank lines but preserves internal formatting", () => {
    const body = "\n\nWhat and why:\n\n\nFirst.\n\nSecond.\n\n\n";
    expect(parseDescriptionSections(body).whatAndWhy).toBe("First.\n\nSecond.");
  });
});

describe("missingDescriptionSections", () => {
  it("returns both names in order for an empty body", () => {
    expect(parseDescriptionSections("")).toEqual({ whatAndWhy: null, howItWasTested: null });
    expect(missingDescriptionSections("")).toEqual(["What and why", "How it was tested"]);
    expect(missingDescriptionSections("just a subject-ish line\n")).toEqual([
      "What and why",
      "How it was tested",
    ]);
  });

  it("names only the missing section", () => {
    expect(missingDescriptionSections("What and why:\nWhy.\n")).toEqual(["How it was tested"]);
    expect(missingDescriptionSections("How it was tested:\nTested.\n")).toEqual(["What and why"]);
  });

  it("does not treat trailer lines as section content", () => {
    const body = "What and why:\nNeeded.\n\nHow it was tested:\n\nRisk: medium\n";
    expect(parseDescriptionSections(body).howItWasTested).toBeNull();
    expect(missingDescriptionSections(body)).toEqual(["How it was tested"]);
  });

  it("treats a section with empty content as missing", () => {
    const body = "What and why:\n\nHow it was tested:\nTested.\n";
    expect(parseDescriptionSections(body).whatAndWhy).toBeNull();
    expect(missingDescriptionSections(body)).toEqual(["What and why"]);
    const both = "## What and why\n\n## How it was tested\n\n";
    expect(missingDescriptionSections(both)).toEqual(["What and why", "How it was tested"]);
  });
});

describe("parseTrailerBlock and Risk trailer", () => {
  it("parses a git trailer block preceded by a blank line", () => {
    const message = "feat: x\n\nBody.\n\nRisk: medium\nCoin: right";
    expect(parseTrailerBlock(message)).toEqual([
      { key: "Risk", value: "medium" },
      { key: "Coin", value: "right" },
    ]);
    expect(hasRiskTrailer(message)).toBe(true);
    expect(hasRiskTrailer("feat: x\n\nrisk: none")).toBe(true);
  });

  it("rejects a trailer-like line without a blank line before the block (git semantics)", () => {
    expect(parseTrailerBlock("feat: x\nRisk: medium")).toEqual([]);
    expect(hasRiskTrailer("feat: x\nRisk: medium")).toBe(false);
  });

  it("rejects a last paragraph containing prose alongside Risk (git wants trailers only)", () => {
    const proseThenRisk = "feat: x\n\nSome prose line\nRisk: medium";
    const riskThenProse = "feat: x\n\nRisk: medium\nmore prose";
    expect(parseTrailerBlock(proseThenRisk)).toEqual([]);
    expect(parseTrailerBlock(riskThenProse)).toEqual([]);
    expect(hasRiskTrailer(proseThenRisk)).toBe(false);
    expect(hasRiskTrailer(riskThenProse)).toBe(false);
  });

  it("stripRiskTrailer removes only the Risk trailer, keeps sections and other trailers, and is idempotent (S6)", () => {
    const message =
      "feat(core): add the core\n\nWhat and why:\nAdd the core module.\n\nHow it was tested:\nRan core tests.\n\nRisk: medium\nCo-authored-by: Test <test@example.test>";
    const stripped = stripRiskTrailer(message);
    expect(stripped).not.toMatch(/^Risk:/m);
    expect(stripped).toContain("What and why:\nAdd the core module.");
    expect(stripped).toContain("How it was tested:\nRan core tests.");
    expect(stripped).toContain("Co-authored-by: Test <test@example.test>");
    expect(stripped.startsWith("feat(core): add the core")).toBe(true);
    // Idempotent: stripping an already-clean message changes nothing.
    expect(stripRiskTrailer(stripped)).toBe(stripped);
    // A Risk-only trailer block disappears entirely, with no dangling blanks.
    const riskOnly = stripRiskTrailer(`${message.split("\n\nRisk:")[0]}\n\nRisk: medium\n`);
    expect(riskOnly.endsWith("Ran core tests.")).toBe(true);
    expect(stripRiskTrailer(riskOnly)).toBe(riskOnly);
  });

  it("accepts an indented continuation and rejects an empty Risk value", () => {
    const continued = "feat: x\n\nRisk: item 3 (reason\n  continued)";
    expect(parseTrailerBlock(continued)).toEqual([
      { key: "Risk", value: "item 3 (reason continued)" },
    ]);
    expect(hasRiskTrailer("feat: x\n\nRisk: ")).toBe(false);
  });
});

describe("reflowParagraphs", () => {
  it("joins soft-wrapped prose lines into a full-width paragraph and keeps blocks", () => {
    const input = [
      "Add automatic session expiration to prevent users from",
      "keeping invalid sessions active indefinitely.",
      "",
      "- refresh token rotation",
      "- expired sessions",
      "",
      "```",
      "npm test",
      "```",
    ].join("\n");
    expect(reflowParagraphs(input)).toBe(
      "Add automatic session expiration to prevent users from keeping invalid sessions active indefinitely.\n\n- refresh token rotation\n- expired sessions\n\n```\nnpm test\n```",
    );
  });

  it("keeps a trailing-backslash hard break as a single backslash", () => {
    expect(reflowParagraphs("Line one\\\nline two")).toBe("Line one\\\nline two");
  });

  it("keeps code fences longer than three characters intact", () => {
    const input = ["````", "```", "one", "two", "````"].join("\n");
    expect(reflowParagraphs(input)).toBe(input);
  });

  it("keeps GFM tables without outer pipes on their own lines", () => {
    const table = ["Test | Result", "--- | ---", "unit | passed"].join("\n");
    expect(reflowParagraphs(table)).toBe(table);
  });

  it("still joins prose that contains a pipe when it is not a table", () => {
    expect(reflowParagraphs("Use the pipe | operator\nto chain commands")).toBe(
      "Use the pipe | operator to chain commands",
    );
  });

  it("does not mistake a mismatched header and delimiter for a table", () => {
    const input = "A | B | C\n--- | ---\nthis | remains\nwrapped prose";
    expect(reflowParagraphs(input)).toBe(input.replaceAll("\n", " "));
    expect(wrappedParagraphSections(`What and why:\n${input}`)).toEqual(["What and why"]);
  });

  it("preserves GFM body rows with one cell and no pipes", () => {
    const input = "A | B\n--- | ---\nfirst cell only\nsecond cell only";
    expect(reflowParagraphs(input)).toBe(input);
    expect(wrappedParagraphSections(`What and why:\n${input}`)).toEqual([]);
  });

  it("counts only unescaped table separators", () => {
    const table = "East \\| West | North\n:--- | ---:\none | two";
    expect(reflowParagraphs(table)).toBe(table);
    expect(wrappedParagraphSections(`What and why:\n${table}`)).toEqual([]);

    const prose = "East \\| West\n:--- | ---:\nwrapped\nprose";
    expect(reflowParagraphs(prose)).toBe(prose.replaceAll("\n", " "));
    expect(wrappedParagraphSections(`What and why:\n${prose}`)).toEqual(["What and why"]);
  });

  it("detects wrapped prose after a table and thematic break", () => {
    const input = "| East | West |\n| --- | --- |\n| one | two |\n***\nwrapped\nprose";
    expect(wrappedParagraphSections(`What and why:\n${input}`)).toEqual(["What and why"]);
  });

  it("does not use a blockquote as a table header", () => {
    const input = "> East | West\n--- | ---\nplain one\nplain two";
    expect(reflowParagraphs(input)).toBe("> East | West\n--- | --- plain one plain two");
    expect(wrappedParagraphSections(`What and why:\n${input}`)).toEqual(["What and why"]);
  });

  it("does not use an indented code line as a table header", () => {
    const input = "    > Alpha | Beta\n:--- | ---:\nafterward one\nafterward two";
    expect(reflowParagraphs(input)).toBe(
      "    > Alpha | Beta\n:--- | ---: afterward one afterward two",
    );
    expect(wrappedParagraphSections(`What and why:\n${input}`)).toEqual(["What and why"]);
  });

  it.each(["    ", "\t", " \t"])("excludes code-indent table headers: %j", (indent) => {
    const header = `${indent}Alpha | Beta`;
    const input = `${header}\n:--- | ---:\nplain one\nplain two`;
    expect(reflowParagraphs(input)).toBe(`${header}\n:--- | ---: plain one plain two`);
    expect(wrappedParagraphSections(`What and why:\n${input}`)).toEqual(["What and why"]);
  });

  it.each(["#", "##", "###", "## Notes"])("ends the table at the ATX heading %s", (heading) => {
    const table = "| Fruit | Count |\n| :-- | --: |\n| pear | 4 |";
    const input = `${table}\n${heading}\nplain one\nplain two`;
    expect(reflowParagraphs(input)).toBe(`${table}\n${heading}\nplain one plain two`);
  });
});

describe("wrappedParagraphSections", () => {
  it("flags hard-wrapped prose in a section but not lists or code fences", () => {
    const wrapped =
      "What and why:\nLine one\nline two continues.\n\nHow it was tested:\n- npm test\n- lint";
    expect(wrappedParagraphSections(wrapped)).toEqual(["What and why"]);
    const clean = "What and why:\nOne full line.\n\nHow it was tested:\n- npm test";
    expect(wrappedParagraphSections(clean)).toEqual([]);
  });

  it("ignores fences longer than three characters and tables without outer pipes", () => {
    const fenced =
      "What and why:\n````\n```\nline one\nline two\n````\n\nHow it was tested:\n- npm test";
    expect(wrappedParagraphSections(fenced)).toEqual([]);
    const table =
      "What and why:\nTest | Result\n--- | ---\nunit | passed\n\nHow it was tested:\n- npm test";
    expect(wrappedParagraphSections(table)).toEqual([]);
  });

  it.each(["#", "##", "###", "## Notes"])(
    "detects wrapped prose in a description section after %s",
    (heading) => {
      const table = "Tool | State\n:--- | ---:\nnode | ready";
      const prefix = `${table}\n${heading}\nHow it was tested:\n`;
      expect(wrappedParagraphSections(`${prefix}First part\nsecond part`)).toEqual([
        "How it was tested",
      ]);
      expect(wrappedParagraphSections(`${prefix}First part second part`)).toEqual([]);
    },
  );
});
