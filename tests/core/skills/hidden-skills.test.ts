import { describe, expect, it } from "vitest";
import {
  CHAINED_PR_SKILL_NAME,
  hiddenSkillForPrompt,
  hiddenSkillNames,
  SUPERSEDED_CHAINED_PR_SKILL_NAME,
} from "../../../lib/skills/hidden-skills.ts";

describe("hidden skill names (S12)", () => {
  it("exports the superseded and our skill names", () => {
    expect(SUPERSEDED_CHAINED_PR_SKILL_NAME).toBe("gentle-ai-chained-pr");
    expect(CHAINED_PR_SKILL_NAME).toBe("chained-pr");
  });

  it("hides the superseded skill only when chained-pr is loaded", () => {
    expect(hiddenSkillNames([{ name: "chained-pr" }, { name: "gentle-ai-chained-pr" }])).toEqual(
      new Set(["gentle-ai-chained-pr"]),
    );
    expect(hiddenSkillNames([{ name: "gentle-ai-chained-pr" }, { name: "branch-pr" }])).toEqual(
      new Set<string>(),
    );
    expect(hiddenSkillNames([{ name: "chained-pr" }])).toEqual(new Set(["gentle-ai-chained-pr"]));
    expect(hiddenSkillNames([{ name: "branch-pr" }])).toEqual(new Set<string>());
  });

  it("matches by exact name regardless of path fields", () => {
    expect(
      hiddenSkillNames([
        { name: "chained-pr", filePath: "/any/where/SKILL.md" },
        { name: "gentle-ai-chained-pr", filePath: "/totally/other/SKILL.md" },
      ]),
    ).toEqual(new Set(["gentle-ai-chained-pr"]));
    expect(hiddenSkillNames([{ name: "chained-pr-2" }])).toEqual(new Set<string>());
    expect(hiddenSkillNames([{ name: "xchained-pr" }])).toEqual(new Set<string>());
    expect(hiddenSkillNames([{ name: "Chained-Pr" }])).toEqual(new Set<string>());
  });

  it("is fail-open for empty, non-array, and malformed input", () => {
    expect(hiddenSkillNames([])).toEqual(new Set<string>());
    expect(hiddenSkillNames(null)).toEqual(new Set<string>());
    expect(hiddenSkillNames(undefined)).toEqual(new Set<string>());
    expect(hiddenSkillNames("chained-pr")).toEqual(new Set<string>());
    expect(hiddenSkillNames([null, 42, {}, { name: 7 }, { name: "" }])).toEqual(new Set<string>());
    expect(hiddenSkillNames([{ name: "chained-pr" }, null, { name: 7 }])).toEqual(
      new Set(["gentle-ai-chained-pr"]),
    );
  });

  it("keeps our chained-pr skill visible and hides the superseded one when gh stack is unavailable (S7)", () => {
    expect(
      hiddenSkillNames([{ name: "chained-pr" }, { name: "gentle-ai-chained-pr" }], {
        ghStackAvailable: false,
      }),
    ).toEqual(new Set(["gentle-ai-chained-pr"]));
    expect(hiddenSkillNames([{ name: "chained-pr" }], { ghStackAvailable: false })).toEqual(
      new Set(["gentle-ai-chained-pr"]),
    );
    expect(
      hiddenSkillNames([{ name: "gentle-ai-chained-pr" }, { name: "branch-pr" }], {
        ghStackAvailable: false,
      }),
    ).toEqual(new Set<string>());
    expect(
      hiddenSkillNames([{ name: "chained-pr" }, { name: "gentle-ai-chained-pr" }], {
        ghStackAvailable: true,
      }),
    ).toEqual(new Set(["gentle-ai-chained-pr"]));
  });

  it("marks a hidden skill for the agent prompt without mutating the host object", () => {
    const skill = {
      name: "gentle-ai-chained-pr",
      filePath: "/any/where/SKILL.md",
      description: "superseded",
    };
    const hidden = hiddenSkillForPrompt(skill);
    expect(hidden).toEqual({ ...skill, disableModelInvocation: true });
    expect(hidden).not.toBe(skill);
    expect(Object.hasOwn(skill, "disableModelInvocation")).toBe(false);
    expect(hiddenSkillForPrompt(null)).toBeNull();
    expect(hiddenSkillForPrompt("text")).toBe("text");
    expect(hiddenSkillForPrompt([1, 2])).toEqual([1, 2]);
  });
});
