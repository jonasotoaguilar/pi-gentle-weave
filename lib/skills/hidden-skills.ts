/**
 * Name-based hiding of the superseded Gentle Shell chained-PR skills (S12).
 *
 * This plugin ships its own PR-strategy skill (`pr-strategy`); when that skill is loaded, the
 * superseded `gentle-ai-chained-pr` and `gentle-ai-branch-pr` must leave the agent context and
 * their hooks must stop firing, so the agent only sees one PR-strategy skill. The toggle flips
 * when `gh stack` is unavailable: chain strategies cannot run without it, so our
 * `pr-strategy` skill is hidden instead and the superseded skills stay visible/enabled as the
 * fallback. Matching is by skill name only, never by path: registry entries are keyed by
 * resolved `SKILL.md` path, so a path filter would miss the same skill installed anywhere
 * else. Pure and Pi-independent; never throws.
 */

/** The superseded Gentle Shell chained-PR skill hidden while ours is loaded and `gh stack` works. */
export const SUPERSEDED_CHAINED_PR_SKILL_NAME = "gentle-ai-chained-pr";

/** The superseded Gentle Shell branch-PR skill, hidden the same way as the chained-PR one. */
export const SUPERSEDED_BRANCH_PR_SKILL_NAME = "gentle-ai-branch-pr";

/** The superseded Gentle Shell skills this plugin's `pr-strategy` skill replaces. */
export const SUPERSEDED_SKILL_NAMES: readonly string[] = [
  SUPERSEDED_CHAINED_PR_SKILL_NAME,
  SUPERSEDED_BRANCH_PR_SKILL_NAME,
];

/** This plugin's own PR-strategy skill; its presence toggles the superseded skills. */
export const PR_STRATEGY_SKILL_NAME = "pr-strategy";

function nameOf(value: unknown): string | null {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const name = (value as Record<string, unknown>).name;
    return typeof name === "string" && name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

/**
 * The agent-facing copy of a host-resolved skill that must stay out of the model view.
 *
 * Keeps the host list entry (never drops it) and returns a clone carrying
 * `disableModelInvocation: true`: Pi omits it from `<available_skills>`, and Gentle Shell's
 * effective-skills block then treats its path as already known and skips it instead of
 * re-advertising the on-disk copy of a skill that left the host list. The original object
 * is never mutated; non-object input is returned unchanged. Never throws.
 */
export function hiddenSkillForPrompt<T>(skill: T): T {
  try {
    if (typeof skill !== "object" || skill === null || Array.isArray(skill)) return skill;
    return { ...(skill as Record<string, unknown>), disableModelInvocation: true } as T;
  } catch {
    return skill;
  }
}

/** Options for {@link hiddenSkillNames}. */
export interface HiddenSkillNamesOptions {
  /**
   * Whether the `gh stack` capability behind the `pr_publish` tools is available. When
   * `false`, the toggle flips: our `pr-strategy` skill is hidden instead of the superseded
   * ones. Any other value (including omitted) means available.
   */
  ghStackAvailable?: boolean;
}

/**
 * The set of skill names to hide for a host-loaded skill list: when a skill named
 * `pr-strategy` is present (by name, regardless of its path), both superseded names
 * (`gentle-ai-chained-pr`, `gentle-ai-branch-pr`) when `gh stack` is available, or our own
 * `pr-strategy` when it is not; an empty set otherwise. Malformed input fails open
 * (nothing hidden). Never throws.
 */
export function hiddenSkillNames(
  loadedSkills: unknown,
  options?: HiddenSkillNamesOptions,
): Set<string> {
  const hidden = new Set<string>();
  try {
    if (!Array.isArray(loadedSkills)) return hidden;
    for (const skill of loadedSkills) {
      if (nameOf(skill) === PR_STRATEGY_SKILL_NAME) {
        if (options?.ghStackAvailable === false) {
          hidden.add(PR_STRATEGY_SKILL_NAME);
        } else {
          for (const name of SUPERSEDED_SKILL_NAMES) hidden.add(name);
        }
        break;
      }
    }
  } catch {
    return new Set<string>();
  }
  return hidden;
}
