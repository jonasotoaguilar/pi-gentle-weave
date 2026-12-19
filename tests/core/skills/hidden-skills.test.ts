import { describe, expect, it } from "vitest";
import {
  CHAINED_PR_TOOL_SKILL_NAME,
  hiddenSkillNames,
  SUPERSEDED_CHAINED_PR_SKILL_NAME,
} from "../../../lib/skills/hidden-skills.ts";

describe("hidden skill names (S12)", () => {
  it("exports the superseded and our skill names", () => {
    expect(SUPERSEDED_CHAINED_PR_SKILL_NAME).toBe("gentle-ai-chained-pr");
    expect(CHAINED_PR_TOOL_SKILL_NAME).toBe("chained-pr-tool");
  });

  it("hides the superseded skill only when chained-pr-tool is loaded", () => {
    expect(
      hiddenSkillNames([{ name: "chained-pr-tool" }, { name: "gentle-ai-chained-pr" }]),
    ).toEqual(new Set(["gentle-ai-chained-pr"]));
    expect(hiddenSkillNames([{ name: "gentle-ai-chained-pr" }, { name: "branch-pr" }])).toEqual(
      new Set<string>(),
    );
    expect(hiddenSkillNames([{ name: "chained-pr-tool" }])).toEqual(
      new Set(["gentle-ai-chained-pr"]),
    );
    expect(hiddenSkillNames([{ name: "branch-pr" }])).toEqual(new Set<string>());
  });

  it("matches by exact name regardless of path fields", () => {
    expect(
      hiddenSkillNames([
        { name: "chained-pr-tool", filePath: "/any/where/SKILL.md" },
        { name: "gentle-ai-chained-pr", filePath: "/totally/other/SKILL.md" },
      ]),
    ).toEqual(new Set(["gentle-ai-chained-pr"]));
    expect(hiddenSkillNames([{ name: "chained-pr-tool-2" }])).toEqual(new Set<string>());
    expect(hiddenSkillNames([{ name: "xchained-pr-tool" }])).toEqual(new Set<string>());
    expect(hiddenSkillNames([{ name: "Chained-Pr-Tool" }])).toEqual(new Set<string>());
  });

  it("is fail-open for empty, non-array, and malformed input", () => {
    expect(hiddenSkillNames([])).toEqual(new Set<string>());
    expect(hiddenSkillNames(null)).toEqual(new Set<string>());
    expect(hiddenSkillNames(undefined)).toEqual(new Set<string>());
    expect(hiddenSkillNames("chained-pr-tool")).toEqual(new Set<string>());
    expect(hiddenSkillNames([null, 42, {}, { name: 7 }, { name: "" }])).toEqual(new Set<string>());
    expect(hiddenSkillNames([{ name: "chained-pr-tool" }, null, { name: 7 }])).toEqual(
      new Set(["gentle-ai-chained-pr"]),
    );
  });
});
