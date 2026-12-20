/**
 * Name-based hiding of the superseded Gentle Shell chained-PR skill (S12).
 *
 * This plugin ships its own chained-PR skill (`chained-pr`); when that skill is loaded and
 * `gh stack` is available, the superseded `gentle-ai-chained-pr` must leave the agent context
 * and its hooks must stop firing, so the agent only sees one chained-PR skill. When `gh stack`
 * is unavailable (S11) our own skill is hidden instead and the superseded one stays enabled.
 * Matching is by skill name only, never by path: registry entries are keyed by resolved
 * `SKILL.md` path, so a path filter would
 * miss the same skill installed anywhere else. Pure and Pi-independent; never throws.
 */

/** The superseded Gentle Shell skill hidden while our chained-PR skill is loaded. */
export const SUPERSEDED_CHAINED_PR_SKILL_NAME = "gentle-ai-chained-pr";

/** This plugin's own chained-PR skill; its presence hides the superseded one. */
export const CHAINED_PR_SKILL_NAME = "chained-pr";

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

/** Availability of the `gh stack` capability our chained-PR skill needs (S11). */
export interface HiddenSkillNamesOptions {
  /**
   * When `false`, our `chained-pr` skill is hidden instead of the superseded one:
   * without `gh stack` our skill never exposes and `gentle-ai-chained-pr` stays
   * enabled. Defaults to `true` (the historical behavior) when omitted.
   */
  ghStackAvailable?: boolean;
}

/**
 * The set of skill names to hide for a host-loaded skill list: exactly
 * `{gentle-ai-chained-pr}` when a skill named `chained-pr` is present (by name,
 * regardless of its path) and `gh stack` is available, exactly `{chained-pr}`
 * when `gh stack` is unavailable (S11), and an empty set otherwise. Malformed
 * input fails open (nothing hidden). Never throws.
 */
export function hiddenSkillNames(
  loadedSkills: unknown,
  options?: HiddenSkillNamesOptions,
): Set<string> {
  const hidden = new Set<string>();
  try {
    if (!Array.isArray(loadedSkills)) return hidden;
    const ghStackAvailable = options?.ghStackAvailable !== false;
    for (const skill of loadedSkills) {
      if (nameOf(skill) === CHAINED_PR_SKILL_NAME) {
        hidden.add(ghStackAvailable ? SUPERSEDED_CHAINED_PR_SKILL_NAME : CHAINED_PR_SKILL_NAME);
        break;
      }
    }
  } catch {
    return new Set<string>();
  }
  return hidden;
}
