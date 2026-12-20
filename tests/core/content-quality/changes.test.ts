import { describe, expect, it } from "vitest";
import { changesFromToolResult } from "../../../lib/content-quality/extract/changes.ts";

const base = { isError: false, toolCallId: "call-1" };

describe("changesFromToolResult", () => {
  it("maps write to a whole-file hunk", () => {
    expect(
      changesFromToolResult({
        ...base,
        toolName: "write",
        input: { path: "src/a.ts", content: "const x = 1;\n" },
      }),
    ).toEqual([{ file: "src/a.ts", added: "const x = 1;\n", wholeFile: true }]);
  });

  it("maps edit and multiedit edits arrays to one hunk each", () => {
    expect(
      changesFromToolResult({
        ...base,
        toolName: "edit",
        input: {
          path: "src/a.ts",
          edits: [
            { oldText: "old one", newText: "new one here" },
            { oldText: "old two", newText: "new two here" },
          ],
        },
      }),
    ).toEqual([
      { file: "src/a.ts", added: "new one here", oldText: "old one", newText: "new one here" },
      { file: "src/a.ts", added: "new two here", oldText: "old two", newText: "new two here" },
    ]);
    expect(
      changesFromToolResult({
        ...base,
        toolName: "multiedit",
        input: { path: "src/b.ts", edits: [{ oldText: "a", newText: "b" }] },
      }),
    ).toHaveLength(1);
  });

  it("maps a str_replace-style single oldText/newText input", () => {
    expect(
      changesFromToolResult({
        ...base,
        toolName: "str_replace",
        input: { path: "src/a.ts", oldText: "before", newText: "after text" },
      }),
    ).toEqual([
      { file: "src/a.ts", added: "after text", oldText: "before", newText: "after text" },
    ]);
  });

  it("parses unified-diff apply_patch input per file and hunk", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      " const kept = 1;",
      "-// old comment text here",
      "+// new comment text here",
      "+const added = 2;",
      "diff --git a/src/b.ts b/src/b.ts",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -5,1 +5,2 @@",
      " const before = 5;",
      '+const item = { label: "Save now" };',
      "",
    ].join("\n");
    const hunks = changesFromToolResult({
      ...base,
      toolName: "apply_patch",
      input: { patch },
    });
    expect(hunks).toEqual([
      {
        file: "src/a.ts",
        added: "// new comment text here\nconst added = 2;",
        oldText: "// old comment text here",
        newText: "// new comment text here\nconst added = 2;",
      },
      {
        file: "src/b.ts",
        added: 'const item = { label: "Save now" };',
        oldText: "",
        newText: 'const item = { label: "Save now" };',
      },
    ]);
  });

  it("parses the *** Begin Patch apply_patch format", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      " const kept = 1;",
      "-// removed comment line here",
      "+// added comment line here",
      "*** End Patch",
      "",
    ].join("\n");
    const hunks = changesFromToolResult({
      ...base,
      toolName: "apply_patch",
      input: { patch },
    });
    expect(hunks).toEqual([
      {
        file: "src/a.ts",
        added: "// added comment line here",
        oldText: "// removed comment line here",
        newText: "// added comment line here",
      },
    ]);
  });

  it("parses the patch tool's Begin Patch input like apply_patch", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@",
      " const kept = 1;",
      "-// removed comment line here",
      "+// added comment line here",
      "*** End Patch",
      "",
    ].join("\n");
    expect(changesFromToolResult({ ...base, toolName: "patch", input: { patch } })).toEqual([
      {
        file: "src/a.ts",
        added: "// added comment line here",
        oldText: "// removed comment line here",
        newText: "// added comment line here",
      },
    ]);
  });

  it("parses the patch tool's unified-diff input like apply_patch", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,1 +1,2 @@",
      " const kept = 1;",
      "+// added comment line here",
      "",
    ].join("\n");
    const hunks = changesFromToolResult({ ...base, toolName: "patch", input: { patch } });
    expect(hunks).toEqual([
      {
        file: "src/a.ts",
        added: "// added comment line here",
        oldText: "",
        newText: "// added comment line here",
      },
    ]);
  });

  it("fails open with [] for errors, unknown tools, codemode and unparseable patches", () => {
    expect(
      changesFromToolResult({
        toolName: "write",
        toolCallId: "c",
        isError: true,
        input: { path: "a.ts", content: "x" },
      }),
    ).toEqual([]);
    expect(changesFromToolResult({ ...base, toolName: "read", input: { path: "a.ts" } })).toEqual(
      [],
    );
    expect(
      changesFromToolResult({ ...base, toolName: "codemode", input: { code: "edit(...)" } }),
    ).toEqual([]);
    expect(
      changesFromToolResult({ ...base, toolName: "apply_patch", input: { patch: "garbage" } }),
    ).toEqual([]);
    expect(changesFromToolResult({ ...base, toolName: "apply_patch", input: {} })).toEqual([]);
    expect(changesFromToolResult({ ...base, toolName: "write", input: { path: "a.ts" } })).toEqual(
      [],
    );
  });

  it("rejects a Begin Patch text truncated before its End Patch line", () => {
    const truncated = [
      "*** Begin Patch",
      "*** Add File: truncated.ts",
      "+// const delay = 3;",
      "+export const interval = delay;",
    ].join("\n");
    expect(
      changesFromToolResult({ ...base, toolName: "patch", input: { patch: truncated } }),
    ).toEqual([]);
    expect(
      changesFromToolResult({ ...base, toolName: "apply_patch", input: { patch: truncated } }),
    ).toEqual([]);
    const malformedEnd = [
      "*** Begin Patch",
      "*** Add File: malformed.ts",
      "+// const delay = 3;",
      "*** End PatchXYZ",
    ].join("\n");
    for (const toolName of ["patch", "apply_patch"]) {
      expect(changesFromToolResult({ ...base, toolName, input: { patch: malformedEnd } })).toEqual(
        [],
      );
    }
  });
});
