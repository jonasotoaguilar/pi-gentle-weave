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
  it("states the exact guard format: types, scope, sections and Risk trailer", () => {
    const asset = readAsset();
    for (const type of COMMIT_TYPES) expect(asset).toContain(type);
    expect(asset).toContain("(scope) optional lowercase a-z0-9._- only (no commas or spaces)");
    expect(asset).toContain("What and why:");
    expect(asset).toContain("How it was tested:");
    expect(asset).toContain("Risk: none");
    expect(asset).toContain("Risk: item 1 (reason)");
  });

  it("ships the guard-valid shape as a template without a concrete example", () => {
    const asset = readAsset();
    const fence = /```[^\n]*\n([\s\S]*?)```/.exec(asset);
    expect(fence?.[1]).toBeTruthy();
    const template = fence?.[1] ?? "";
    expect(template).toContain("type(scope): description");
    expect(template).toContain("What and why:");
    expect(template).toContain("How it was tested:");
    expect(template).toContain("Risk: none");
    const filled = template
      .replace("type(scope): description", "feat(core): add export")
      .replace("<why the change exists>", "Add the export.")
      .replace("<the checks run and their outcome>", "Ran the focused tests.");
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
