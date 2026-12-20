/**
 * Content Quality profile resolution (proposal section 8.3): pure mapping from the configured
 * `contentQuality` section to a runtime profile. Catalog defaults come first, config overrides
 * second; enablement is orthogonal to severity (`error`/`warning`/`info` in the catalog). A rule
 * on a disabled surface resolves to `"off"`, and unknown rule ids are ignored.
 */

import {
  DEFAULT_EXCLUDED_PATH_GLOBS,
  RULES,
  RULES_BY_ID,
  SURFACES,
  type Surface,
} from "./catalog.ts";

export type SurfaceState = "on" | "off";

/** Per-rule enablement override; severity (`error`/`warning`/`info`) is orthogonal. */
export type RuleState = "on" | "off";

/** Per-item byte cap for a single content item (4 KiB). */
export const MAX_ITEM_BYTES = 4096;

export interface ContentQualityConfig {
  enabled: boolean;
  surfaces: Record<Surface, SurfaceState>;
  rules: Record<string, RuleState>;
  terminology: Record<string, string[]>;
  exclusions: string[];
  maxFindingsPerToolCall: number;
  maxFindingsPerSession: number;
  maxContentBytesPerCall: number;
}

export interface ContentQualityProfile {
  enabled: boolean;
  /** Only the surfaces that are on, in catalog order. */
  surfaces: readonly Surface[];
  rules: Record<string, RuleState>;
  terminology: Record<string, string[]>;
  exclusions: string[];
  maxFindingsPerToolCall: number;
  maxFindingsPerSession: number;
  maxContentBytesPerCall: number;
}

export const defaultContentQualityConfig: ContentQualityConfig = {
  // Automatic edit/write hooks are opt-in (T13): off by default, turned on by
  // global/project config or the per-repo `/content-quality` marker. The skill
  // and the `comments_audit` tool are never gated by this flag.
  enabled: false,
  surfaces: {
    comment: "on",
    docstring: "on",
  },
  rules: {},
  terminology: {},
  exclusions: [],
  maxFindingsPerToolCall: 3,
  maxFindingsPerSession: 12,
  maxContentBytesPerCall: 65536,
};

const RULE_STATES: readonly RuleState[] = ["on", "off"];

function budget(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Resolve a config into the runtime profile: catalog defaults, then valid config overrides. */
export function resolveProfile(config: ContentQualityConfig): ContentQualityProfile {
  const surfaces = SURFACES.filter((surface) => config.surfaces?.[surface] !== "off");
  const onSurfaces = new Set<Surface>(surfaces);

  const rules: Record<string, RuleState> = {};
  for (const rule of RULES) {
    const override = config.rules?.[rule.id];
    const resolved: RuleState =
      override !== undefined && RULE_STATES.includes(override) ? override : "on";
    rules[rule.id] = onSurfaces.has(rule.surface) ? resolved : "off";
  }

  const terminology: Record<string, string[]> = {};
  for (const [term, variants] of Object.entries(config.terminology ?? {})) {
    if (Array.isArray(variants)) {
      terminology[term] = variants.filter((entry): entry is string => typeof entry === "string");
    }
  }

  const exclusions = [...DEFAULT_EXCLUDED_PATH_GLOBS];
  const seen = new Set(exclusions);
  for (const glob of config.exclusions ?? []) {
    if (typeof glob === "string" && !seen.has(glob)) {
      seen.add(glob);
      exclusions.push(glob);
    }
  }

  return {
    enabled: config.enabled !== false,
    surfaces,
    rules,
    terminology,
    exclusions,
    maxFindingsPerToolCall: budget(
      config.maxFindingsPerToolCall,
      defaultContentQualityConfig.maxFindingsPerToolCall,
    ),
    maxFindingsPerSession: budget(
      config.maxFindingsPerSession,
      defaultContentQualityConfig.maxFindingsPerSession,
    ),
    maxContentBytesPerCall: budget(
      config.maxContentBytesPerCall,
      defaultContentQualityConfig.maxContentBytesPerCall,
    ),
  };
}

/** Whether a rule currently produces findings: module on and its resolved state is `"on"`. */
export function isRuleEnabled(profile: ContentQualityProfile, ruleId: string): boolean {
  if (!profile.enabled) return false;
  if (!Object.hasOwn(RULES_BY_ID, ruleId)) return false;
  if (!Object.hasOwn(profile.rules, ruleId)) return false;
  return profile.rules[ruleId] === "on";
}
