/**
 * Name-based hiding of the superseded Gentle Shell chained-PR skill (S12).
 *
 * This plugin ships its own chained-PR skill (`chained-pr`); when that skill is loaded, the
 * superseded `gentle-ai-chained-pr` must leave the agent context and its hooks must stop
 * firing, so the agent only sees one chained-PR skill. Our skill stays visible/available
 * regardless of `gh stack` availability (S7): it also covers the single-PR path, so hiding
 * it on `gh`-only installs would leave no PR skill. The superseded one stays hidden
 * whenever ours is present, regardless of `gh stack`.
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

/** Options for {@link hiddenSkillNames}, retained for caller compatibility. */
export interface HiddenSkillNamesOptions {
  /**
   * Formerly gated hiding of our skill without `gh stack` (S11). Since S7 our skill
   * covers the single-PR path too, so this flag no longer changes the result: the
   * superseded skill is hidden whenever ours is present, regardless of `gh stack`.
   */
  ghStackAvailable?: boolean;
}

/**
 * The set of skill names to hide for a host-loaded skill list: exactly
 * `{gentle-ai-chained-pr}` when a skill named `chained-pr` is present (by name,
 * regardless of its path), regardless of `gh stack` availability (S7), and an
 * empty set otherwise. Our own `chained-pr` skill is never hidden by this
 * function. Malformed input fails open (nothing hidden). Never throws.
 */
export function hiddenSkillNames(
  loadedSkills: unknown,
  _options?: HiddenSkillNamesOptions,
): Set<string> {
  const hidden = new Set<string>();
  try {
    if (!Array.isArray(loadedSkills)) return hidden;
    for (const skill of loadedSkills) {
      if (nameOf(skill) === CHAINED_PR_SKILL_NAME) {
        hidden.add(SUPERSEDED_CHAINED_PR_SKILL_NAME);
        break;
      }
    }
  } catch {
    return new Set<string>();
  }
  return hidden;
}
