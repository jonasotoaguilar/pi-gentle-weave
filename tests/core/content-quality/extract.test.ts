import { describe, expect, it } from "vitest";
import { classify } from "../../../lib/content-quality/classify/surface.ts";
import { profileForPath } from "../../../lib/content-quality/extract/languages.ts";
import { scan } from "../../../lib/content-quality/extract/lexer.ts";
import {
  defaultContentQualityConfig,
  resolveProfile,
} from "../../../lib/content-quality/policy/profile.ts";

function run(file: string, source: string) {
  const language = profileForPath(file);
  if (language === null) throw new Error(`no profile for ${file}`);
  return classify({
    file,
    text: source,
    language,
    items: scan(language, source),
    change: { added: source, wholeFile: true },
    origin: { toolCallId: "call-9", toolName: "write" },
    profile: resolveProfile(defaultContentQualityConfig),
  });
}

describe("extract -> classify end to end", () => {
  it("produces expected surfaces for a small TypeScript sample", () => {
    const source = [
      "/**",
      " * Saves the workspace to disk.",
      " *",
      " * Throws when the directory is missing.",
      " */",
      "export function saveWorkspace(dir: string): void {",
      "  // write the file atomically for safety",
      '  console.error("Could not write the workspace file");',
      '  const item = { label: "Save workspace" };',
      "}",
      "",
    ].join("\n");
    const items = run("app.ts", source);
    expect(items.map((i) => i.surface)).toEqual(["docstring", "comment", "cli.text", "ui.copy"]);
    expect(items[0]?.context).toMatchObject({
      enclosingSymbol: "saveWorkspace",
      declarationKind: "function",
      isExported: true,
    });
    expect(items[0]?.change.added).toBe(source);
  });

  it("produces expected surfaces for a small Python sample", () => {
    const source = [
      '"""Workspace helpers for the project."""',
      "",
      "",
      "def load_workspace(path):",
      '    """Load a workspace from disk."""',
      "    # open the file for reading now",
      '    raise ValueError("The workspace path is not valid")',
      "",
    ].join("\n");
    const items = run("helpers.py", source);
    expect(items.map((i) => i.surface)).toEqual(["docstring", "docstring", "comment", "cli.text"]);
    expect(items[1]?.context.enclosingSymbol).toBe("load_workspace");
    expect(items[3]?.subtype).toBe("error");
  });
});
