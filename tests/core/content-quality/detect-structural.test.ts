import { describe, expect, it } from "vitest";
import {
  cli003Detector,
  com001Detector,
  doc003Detector,
  tool001Detector,
} from "../../../lib/content-quality/detect/structural.ts";
import type { DetectContext } from "../../../lib/content-quality/detect/types.ts";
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
    expect(run(com001Detector, [item("comment", "save({ retry: true });")])[0]?.evidence).toContain(
      "call statement",
    );
    expect(run(com001Detector, [item("comment", "if (ready) { save(); }")])[0]?.evidence).toContain(
      "brace block",
    );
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

const CLI_FILE = [
  'program.option("--output", "Write output to a file");',
  'program.option("--verbose", "Show extra detail");',
  "export const usage = `Usage: tool [options]",
  "  --output   Write output to a file`;",
  "",
].join("\n");

describe("CQ-CLI-003 help completeness", () => {
  const helpItem = item("cli.text", "Usage: tool [options]\n  --output   Write output to a file", {
    subtype: "help",
    context: { anchorKind: "help" },
    location: { file: "cli.ts", startLine: 3, endLine: 4 },
  });

  it("flags a declared flag missing from the help text", () => {
    const findings = run(cli003Detector, [helpItem], {
      readFile: (path) => (path === "cli.ts" ? CLI_FILE : null),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ ruleId: "CQ-CLI-003", match: "--verbose" });
    expect(findings[0]?.evidence).toContain("missing from the help text");
  });

  it("accepts complete help and abstains without file text", () => {
    const complete = item(
      "cli.text",
      "Usage: tool [options]\n  --output   Write output\n  --verbose  Show extra detail",
      {
        subtype: "help",
        context: { anchorKind: "help" },
        location: { file: "cli.ts", startLine: 3, endLine: 4 },
      },
    );
    expect(run(cli003Detector, [complete], { readFile: () => CLI_FILE })).toEqual([]);
    expect(run(cli003Detector, [helpItem])).toEqual([]);
  });
});

const schemaCtx = (text: string, file = "tools.ts"): CtxOverrides => ({
  hunks: [{ file, added: text, wholeFile: true }],
});

describe("CQ-TOOL-001 schema description", () => {
  it("flags a tool schema with no description, reporting the key path", () => {
    const text = [
      "export const tool = {",
      '  name: "getUser",',
      '  inputSchema: { type: "object", properties: {} },',
      "};",
    ].join("\n");
    const findings = run(tool001Detector, [], schemaCtx(text));
    expect(findings.map((f) => f.match)).toEqual(["getUser.description"]);
  });

  it("flags a parameter with no description and an empty one", () => {
    const missing = [
      "export const tool = {",
      '  name: "getUser",',
      '  description: "Returns one user profile for the current workspace",',
      "  inputSchema: {",
      '    type: "object",',
      "    properties: {",
      '      query: { type: "string" },',
      "    },",
      "  },",
      "};",
    ].join("\n");
    expect(run(tool001Detector, [], schemaCtx(missing)).map((f) => f.match)).toEqual([
      "parameters.query.description",
    ]);
    const empty = missing.replace('{ type: "string" }', '{ type: "string", description: "" }');
    expect(run(tool001Detector, [], schemaCtx(empty)).map((f) => f.match)).toEqual([
      "parameters.query.description",
    ]);
  });

  it("accepts complete schemas, variable descriptions, and non-schema objects", () => {
    const complete = [
      "export const tool = {",
      '  name: "getUser",',
      '  description: "Returns one user profile for the current workspace",',
      "  inputSchema: {",
      '    type: "object",',
      "    properties: {",
      '      query: { type: "string", description: "Name of the profile to return" },',
      "    },",
      "  },",
      "};",
    ].join("\n");
    expect(run(tool001Detector, [], schemaCtx(complete))).toEqual([]);
    const variable = complete.replace(
      '"Returns one user profile for the current workspace"',
      "TOOL_DESCRIPTION",
    );
    expect(run(tool001Detector, [], schemaCtx(variable))).toEqual([]);
    expect(
      run(tool001Detector, [], schemaCtx('const config = { name: "x", value: 1 };\n')),
    ).toEqual([]);
  });
});

describe("CQ-DOC-003 ADR structure", () => {
  const adrItem = (file: string, genre: string) =>
    item("docs", "ADR body paragraph with enough prose to matter here.", {
      subtype: genre,
      context: { genre },
      location: { file, startLine: 1, endLine: 1 },
    });

  it("flags an ADR missing its status field", () => {
    const text = "# ADR: Use SQLite\n\n## Decision\n\nStore records in SQLite.\n";
    const findings = run(doc003Detector, [adrItem("adr/0001-use-sqlite.md", "adr")], {
      hunks: [{ file: "adr/0001-use-sqlite.md", added: text }],
    });
    expect(findings.map((f) => f.match)).toEqual(["status"]);
  });

  it("flags an unnumbered ADR filename and accepts a complete ADR", () => {
    const text = "# ADR: Use SQLite\n\nStatus: Accepted\n\n## Decision\n\nStore records.\n";
    const unnumbered = run(doc003Detector, [adrItem("adr/use-sqlite.md", "adr")], {
      hunks: [{ file: "adr/use-sqlite.md", added: text }],
    });
    expect(unnumbered.map((f) => f.match)).toEqual(["numbered filename"]);
    const complete = run(doc003Detector, [adrItem("adr/0001-use-sqlite.md", "adr")], {
      hunks: [{ file: "adr/0001-use-sqlite.md", added: text }],
    });
    expect(complete).toEqual([]);
  });

  it("does not apply ADR checks to ordinary docs", () => {
    const text = "# Guide\n\nSome prose without any ADR structure at all.\n";
    expect(
      run(doc003Detector, [adrItem("guide.md", "unknown")], {
        hunks: [{ file: "guide.md", added: text }],
      }),
    ).toEqual([]);
  });
});
