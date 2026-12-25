import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commitGuardViolations } from "../../../lib/chained-pr/commit-guard.ts";
import { COMMIT_TYPES } from "../../../lib/chained-pr/commits.ts";
import {
  appendCommitMessagePrompt,
  loadCommitMessagePrompt,
} from "../../../lib/prompt/commit-message.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const assetPath = join(root, "assets", "prompt", "commit-message.md");

function readAsset(): string {
  return readFileSync(assetPath, "utf8");
}

describe("commit message prompt asset", () => {
  it("is template-only with a single type note and no example or duplicated rules", () => {
    const asset = readAsset();
    for (const type of COMMIT_TYPES) expect(asset).toContain(type);
    expect(asset).toContain("type(scope): description");
    expect(asset).toContain("What and why:");
    expect(asset).toContain("How it was tested:");
    expect(asset).toContain("Risk: <risk>");
    expect(asset).not.toContain("Risk: none");
    expect(asset).not.toContain("(scope) optional");
    expect(asset).not.toContain("feat(core):");
  });

  it("ships a template that becomes guard-valid when its placeholders are filled", () => {
    const asset = readAsset();
    const fence = /```[^\n]*\n([\s\S]*?)```/.exec(asset);
    expect(fence?.[1]).toBeTruthy();
    const template = fence?.[1] ?? "";
    const filled = template
      .replace("type(scope): description", "feat(core): add export")
      .replace("<why>", "Add the export.")
      .replace("<how>", "Ran the focused tests.")
      .replace("<risk>", "none");
    expect(commitGuardViolations(`git commit -m '${filled.replace(/'/g, "'\\''")}'`, root)).toEqual(
      [],
    );
  });

  it("loads the asset relative to the module", () => {
    expect(loadCommitMessagePrompt()).toBe(readAsset().trim());
  });

  it("fails open (null) when the asset cannot be read", () => {
    expect(
      loadCommitMessagePrompt(() => {
        throw new Error("missing");
      }),
    ).toBeNull();
  });
});

describe("appendCommitMessagePrompt", () => {
  const prompt = "COMMIT FORMAT PROMPT";

  it("sets appendSystemPrompt when absent and preserves existing text byte-for-byte", () => {
    const empty: { appendSystemPrompt?: string } = {};
    expect(appendCommitMessagePrompt(empty, prompt)).toBe(true);
    expect(empty.appendSystemPrompt).toBe(prompt);

    const existing = "EXISTING\nwith trailing spaces   \n";
    const options = { appendSystemPrompt: existing };
    expect(appendCommitMessagePrompt(options, prompt)).toBe(true);
    expect(options.appendSystemPrompt.startsWith(existing)).toBe(true);
    expect(options.appendSystemPrompt).toContain(prompt);
  });

  it("is idempotent: appending twice to the same options is a no-op", () => {
    const options: { appendSystemPrompt?: string } = { appendSystemPrompt: "base" };
    expect(appendCommitMessagePrompt(options, prompt)).toBe(true);
    const afterFirst = options.appendSystemPrompt;
    expect(appendCommitMessagePrompt(options, prompt)).toBe(false);
    expect(options.appendSystemPrompt).toBe(afterFirst);
    expect(options.appendSystemPrompt?.split(prompt)).toHaveLength(2);
  });

  it("fails open without throwing when options are missing or the prompt is unreadable", () => {
    expect(() => appendCommitMessagePrompt(undefined, prompt)).not.toThrow();
    expect(appendCommitMessagePrompt(undefined, prompt)).toBe(false);
    expect(appendCommitMessagePrompt(null, prompt)).toBe(false);
    const options = { appendSystemPrompt: "base" };
    expect(appendCommitMessagePrompt(options, null)).toBe(false);
    expect(options.appendSystemPrompt).toBe("base");
    expect(appendCommitMessagePrompt(options, "   ")).toBe(false);
    expect(options.appendSystemPrompt).toBe("base");
  });

  it("leaves a non-string appendSystemPrompt untouched", () => {
    const options = { appendSystemPrompt: 42 as unknown as string };
    expect(appendCommitMessagePrompt(options, prompt)).toBe(false);
    expect(options.appendSystemPrompt).toBe(42);
  });

  it("appends the shipped asset content by default", () => {
    const options: { appendSystemPrompt?: string } = {};
    expect(appendCommitMessagePrompt(options)).toBe(true);
    expect(options.appendSystemPrompt).toBe(loadCommitMessagePrompt());
  });
});
