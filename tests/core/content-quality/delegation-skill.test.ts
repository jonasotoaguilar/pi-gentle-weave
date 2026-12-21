import { describe, expect, it } from "vitest";
import {
  ensureSkillInDelegationPrompt,
  injectSkillIntoDelegationInput,
  SKILLS_TO_LOAD_HEADING,
} from "../../../lib/content-quality/delegation-skill.ts";

const SKILL_PATH = "/repo/skills/content-quality/SKILL.md";

describe("ensureSkillInDelegationPrompt", () => {
  it("appends the skills section at the end when the prompt has none", () => {
    const prompt = "Do the work.";
    expect(ensureSkillInDelegationPrompt(prompt, SKILL_PATH)).toBe(
      `Do the work.\n\n${SKILLS_TO_LOAD_HEADING}\n- \`${SKILL_PATH}\`\n`,
    );
  });

  it("adds the path to an existing section and keeps the rest of the prompt intact", () => {
    const prompt = `Spec\n\n${SKILLS_TO_LOAD_HEADING}\n- \`/other/SKILL.md\`\n\n## Target\nDo it.`;
    const next = ensureSkillInDelegationPrompt(prompt, SKILL_PATH);
    expect(next).toBe(
      `Spec\n\n${SKILLS_TO_LOAD_HEADING}\n- \`/other/SKILL.md\`\n- \`${SKILL_PATH}\`\n\n## Target\nDo it.`,
    );
  });

  it("leaves the prompt unchanged when the section already lists the path", () => {
    const prompt = `${SKILLS_TO_LOAD_HEADING}\n- \`${SKILL_PATH}\`\n`;
    expect(ensureSkillInDelegationPrompt(prompt, SKILL_PATH)).toBe(prompt);
  });

  it.each([
    "/wt/.workers/2866/skills/content-quality/SKILL.md",
    "`/wt/.pi/skills/content-quality/SKILL.md`",
    "'/wt/skills/content-quality/SKILL.md'",
    '"/wt/skills/content-quality/SKILL.md"',
    "/wt/skills/content-quality/SKILL.md/",
  ])("treats a path rewritten to the child worktree as the same skill: %s", (token) => {
    const prompt = `Spec\n\n${SKILLS_TO_LOAD_HEADING}\n- ${token}\n\n## Steps\n1. Do it.`;
    expect(ensureSkillInDelegationPrompt(prompt, SKILL_PATH)).toBe(prompt);
  });

  it("adds the bullet when the section lists a different skill name", () => {
    const prompt = `${SKILLS_TO_LOAD_HEADING}\n- \`/wt/skills/other-skill/SKILL.md\`\n`;
    expect(ensureSkillInDelegationPrompt(prompt, SKILL_PATH)).toBe(
      `${SKILLS_TO_LOAD_HEADING}\n- \`/wt/skills/other-skill/SKILL.md\`\n- \`${SKILL_PATH}\`\n`,
    );
  });

  it("does not count a backup file or a prose mention as listing the skill", () => {
    for (const line of [
      "- `/wt/skills/content-quality/SKILL.md.bak`",
      "Previous location (not to be loaded): /wt/skills/content-quality/SKILL.md",
      "- Do not load /wt/skills/content-quality/SKILL.md",
    ]) {
      const prompt = `${SKILLS_TO_LOAD_HEADING}\n${line}\n`;
      expect(ensureSkillInDelegationPrompt(prompt, SKILL_PATH)).toBe(
        `${prompt}- \`${SKILL_PATH}\`\n`,
      );
    }
  });

  it("does not treat a path outside the section as listed", () => {
    const prompt = `Mention ${SKILL_PATH} elsewhere.\n\n${SKILLS_TO_LOAD_HEADING}\n- \`/other/SKILL.md\``;
    const next = ensureSkillInDelegationPrompt(prompt, SKILL_PATH);
    expect(next).toBe(
      `Mention ${SKILL_PATH} elsewhere.\n\n${SKILLS_TO_LOAD_HEADING}\n- \`/other/SKILL.md\`\n- \`${SKILL_PATH}\``,
    );
  });

  it("keeps a section that ends at the next heading", () => {
    const prompt = `${SKILLS_TO_LOAD_HEADING}\n\n## Allowed edit surfaces\n- src/**`;
    const next = ensureSkillInDelegationPrompt(prompt, SKILL_PATH);
    expect(next).toBe(
      `${SKILLS_TO_LOAD_HEADING}\n- \`${SKILL_PATH}\`\n\n## Allowed edit surfaces\n- src/**`,
    );
  });
});

describe("injectSkillIntoDelegationInput", () => {
  function run(toolInput: unknown): boolean {
    return injectSkillIntoDelegationInput({
      toolName: "subagent_run",
      toolInput,
      isWorkerAgent: (agent) => agent === "gentle-ai-worker",
      skillPath: SKILL_PATH,
    });
  }

  it("injects into a worker task in place and reports the change", () => {
    const input = { agent: "gentle-ai-worker", task: "Edit the module." };
    expect(run(input)).toBe(true);
    expect(input.task).toContain(`- \`${SKILL_PATH}\``);
  });

  it("rewrites prompt when task is absent", () => {
    const input = { agent: "gentle-ai-worker", prompt: "Edit the module." };
    expect(run(input)).toBe(true);
    expect(input.prompt).toContain(SKILLS_TO_LOAD_HEADING);
    expect(input.prompt).toContain(SKILL_PATH);
  });

  it("covers every worker entry of a batch and leaves siblings untouched", () => {
    const input = [
      { agent: "gentle-ai-worker", task: "one" },
      { agent: "gentle-ai-explore", task: "two" },
      { agent: "gentle-ai-worker", task: "three" },
    ];
    expect(run(input)).toBe(true);
    expect(input[0]?.task).toContain(SKILL_PATH);
    expect(input[1]?.task).toBe("two");
    expect(input[2]?.task).toContain(SKILL_PATH);
  });

  it("is idempotent and ignores non-worker entries and other tools", () => {
    const input = { agent: "gentle-ai-worker", task: "Edit the module." };
    expect(run(input)).toBe(true);
    const once = input.task;
    expect(run(input)).toBe(false);
    expect(input.task).toBe(once);
    expect(run({ agent: "gentle-ai-explore", task: "x" })).toBe(false);
    expect(
      injectSkillIntoDelegationInput({
        toolName: "subagent_continue",
        toolInput: input,
        isWorkerAgent: () => true,
        skillPath: SKILL_PATH,
      }),
    ).toBe(false);
  });
});
