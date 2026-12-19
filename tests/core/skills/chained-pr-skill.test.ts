import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CHAINED_PR_TOOL_SKILL_NAME,
  SUPERSEDED_CHAINED_PR_SKILL_NAME,
} from "../../../lib/skills/hidden-skills.ts";
import { manifestFileIn, parseTriggersManifest } from "../../../lib/skills/skill-triggers.ts";

const SKILL_DIR = fileURLToPath(new URL("../../../skills/chained-pr-tool", import.meta.url));

const PRETOOL_BASH = [
  "gh pr create",
  "gh pr edit",
  "gh pr ready",
  "gh pr merge",
  "gh stack init",
  "gh stack submit",
  "gh stack rebase",
  "gh stack merge",
  "gh stack unstack",
];

describe("chained-pr-tool skill package", () => {
  it("declares the skill name the compatibility filter hides gentle-ai-chained-pr for", () => {
    const text = readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
    const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
    expect(frontMatter).toContain(`name: ${CHAINED_PR_TOOL_SKILL_NAME}`);
    expect(SUPERSEDED_CHAINED_PR_SKILL_NAME).toBe("gentle-ai-chained-pr");
  });

  it("ships hooks/triggers.json with the gh pr/stack bash guards as manifest rules", () => {
    const parsed = parseTriggersManifest(readFileSync(manifestFileIn(SKILL_DIR), "utf8"));
    expect(parsed).not.toBeNull();
    const before = (parsed?.bash ?? []).filter((rule) => rule.when === "before");
    expect(before.flatMap((rule) => rule.match)).toEqual(PRETOOL_BASH);
    expect(parsed?.prompt).toEqual([]);
  });
});
