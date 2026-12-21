/**
 * Content-quality skill injection into delegated worker prompts.
 *
 * A worker prompt lists the skills it must load under gentle-shell's
 * `## Skills to load before work` heading, one exact absolute skill path per backticked
 * bullet. When the content-quality hooks are active the parent ensures that section names this
 * package's skill, appending the section at the end when the prompt has none.
 */

import { GENTLE_SHELL_RUN_TOOL } from "../adapter/capabilities.ts";

export const SKILLS_TO_LOAD_HEADING = "## Skills to load before work";

const NEXT_SECTION = /^##\s/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function skillBullet(skillPath: string): string {
  return `- \`${skillPath}\``;
}

const SKILL_FILE_SUFFIX = "/SKILL.md";

function lastSegment(value: string): string {
  const trimmed = value.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

/** Skill name of a SKILL.md path: the directory that holds the file. */
function skillNameOf(skillPath: string): string {
  const trimmed = skillPath.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash <= 0 ? "" : lastSegment(trimmed.slice(0, slash));
}

/**
 * Whether a section bullet names this skill's SKILL.md under any root or worktree. Only a
 * `- <absolute path>` bullet counts, and the path must end in `/SKILL.md`, so a backup file or
 * prose inside the section never suppresses the canonical bullet.
 */
function listsSkill(line: string, skillName: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("- ")) return false;
  const token = trimmed
    .slice(2)
    .trim()
    .replace(/^[`'"]+/, "")
    .replace(/[`'"]+$/, "")
    .replace(/\/+$/, "");
  if (!token.startsWith("/") || !token.endsWith(SKILL_FILE_SUFFIX)) return false;
  return lastSegment(token.slice(0, -SKILL_FILE_SUFFIX.length)) === skillName;
}

/**
 * Ensure the prompt lists the skill path under `## Skills to load before work`.
 *
 * Without the heading the section is appended at the end of the prompt; when the heading exists
 * the bullet joins its existing list, or the prompt is returned unchanged if the section already
 * lists this skill. Identity is the skill name (the directory holding its `SKILL.md`), so a path
 * rewritten to another worktree or copied to another root still counts as the same skill.
 */
export function ensureSkillInDelegationPrompt(prompt: string, skillPath: string): string {
  const lines = prompt.split("\n");
  const headingIndex = lines.findIndex((line) => line.trimEnd() === SKILLS_TO_LOAD_HEADING);
  const bullet = skillBullet(skillPath);
  if (headingIndex === -1) {
    const body = prompt.replace(/\s+$/, "");
    return `${body}\n\n${SKILLS_TO_LOAD_HEADING}\n${bullet}\n`;
  }
  let endIndex = lines.length;
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    if (NEXT_SECTION.test(lines[index] ?? "")) {
      endIndex = index;
      break;
    }
  }
  const section = lines.slice(headingIndex + 1, endIndex);
  const skillName = skillNameOf(skillPath);
  const listed =
    skillName === ""
      ? section.some((line) => line.includes(skillPath))
      : section.some((line) => listsSkill(line, skillName));
  if (listed) return prompt;
  let insertAt = endIndex;
  while (insertAt > headingIndex + 1 && (lines[insertAt - 1] ?? "").trim() === "") insertAt -= 1;
  lines.splice(insertAt, 0, bullet);
  return lines.join("\n");
}

export interface DelegationSkillInjection {
  toolName: string;
  toolInput: unknown;
  /** Whether a launch entry targets a managed worker agent. */
  isWorkerAgent: (agent: unknown) => boolean;
  skillPath: string;
}

/**
 * Add the skill to every worker entry of a `subagent_run` call, in place.
 *
 * Single launches and same-message batch arrays are both handled; non-worker entries and any
 * other delegation tool stay untouched.
 */
export function injectSkillIntoDelegationInput(input: DelegationSkillInjection): boolean {
  if (input.toolName !== GENTLE_SHELL_RUN_TOOL) return false;
  const entries = Array.isArray(input.toolInput) ? input.toolInput : [input.toolInput];
  let changed = false;
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (!input.isWorkerAgent(entry.agent)) continue;
    for (const field of ["task", "prompt"] as const) {
      const value = entry[field];
      if (typeof value !== "string" || value.trim() === "") continue;
      const next = ensureSkillInDelegationPrompt(value, input.skillPath);
      if (next !== value) {
        entry[field] = next;
        changed = true;
      }
      break;
    }
  }
  return changed;
}
