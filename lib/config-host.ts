/**
 * Configuration loading from the supported Pi settings surface (PRD section 12).
 *
 * Pi merges global (`~/.pi/agent/settings.json`) and trusted project (`.pi/settings.json`)
 * settings; `pi.getSettings()` returns that merged object, and the launcher reads the same
 * surface through `SettingsManager`. The extension owns one namespaced key and merges it over
 * `defaultConfig`, one layer at a time, in the order given (global before project).
 *
 * Merge semantics, which the tests in `tests/pi/config.test.ts` pin:
 *
 * - An absent field keeps the value from the layer below; the built-in defaults are the bottom
 *   layer, so a partial nested object never drops its sibling defaults.
 * - A field with the wrong type, an unknown enum value or an unknown key is ignored: it neither
 *   fails the session nor resets a value that a lower layer set. `naming.baseRef: null` is an
 *   explicit value (use the repository's configured base), not an invalid one.
 * - Lists are replaced as a whole and never concatenated: `provisioning.allowlist`,
 *   `provisioning.dependencyDirs` and the definitions of one hook name come from a single layer.
 *   Hook names merge one level deep, so a layer that defines `before_reconcile` replaces that
 *   hook's list while an `after_reconcile` list from a lower layer survives.
 * - `contentQuality` maps (`surfaces`, `rules`, `terminology`) merge per key over the layer
 *   below, while its `exclusions` list is replaced as a whole like the other lists. Budgets
 *   must be positive integers; anything else keeps the lower layer's value.
 * - String lists keep only their string entries; a value that is not an array is ignored.
 *   `provisioning.dependencyDirs` also drops entries that are not safe basenames.
 * - `hooks: {}` (and a `hooks` value that is not an object) leaves the lower layer's hooks alone.
 */

import {
  defaultConfig,
  type HookDefinition,
  type HookName,
  type WorkspaceConfig,
} from "./config.ts";
import { RULES_BY_ID, type RuleLevel, SURFACES } from "./content-quality/policy/catalog.ts";
import type { ContentQualityConfig } from "./content-quality/policy/profile.ts";
import { isSafeDependencyDirBasename } from "./provision/dependency-dirs.ts";
import type { AgentRole, RolePolicy } from "./types.ts";

/** Settings key owned by this extension. */
export const SETTINGS_KEY = "piWorkspaces";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/** `baseRef` accepts an explicit `null`; any other non-string value is ignored. */
function baseRef(value: unknown, fallback: string | null): string | null {
  if (value === null) return null;
  if (typeof value === "string") return value.trim() === "" ? null : value;
  return fallback;
}

function strings(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  return value.filter((entry): entry is string => typeof entry === "string");
}

function dependencyDirs(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  return value.filter((entry): entry is string => isSafeDependencyDirBasename(entry));
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function section(value: unknown): Json {
  return isRecord(value) ? value : {};
}

/** The namespaced config object of one settings layer, or null when the layer has none. */
function configLayer(layer: unknown): Json | null {
  if (!isRecord(layer)) return null;
  const namespaced = layer[SETTINGS_KEY];
  return isRecord(namespaced) ? namespaced : null;
}

const RULE_LEVELS: readonly RuleLevel[] = ["off", "note", "review"];

/** Finding budgets are bounded: a layer can tune them, never remove the bound. */
const MAX_CONTENT_QUALITY_BUDGET = 1_000_000;

function budget(value: unknown, fallback: number): number {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_CONTENT_QUALITY_BUDGET
    ? value
    : fallback;
}

/**
 * Merge one `contentQuality` layer over the layer below: maps merge per key, the exclusions
 * list is replaced as a whole, and every invalid entry keeps the lower layer's value.
 */
function contentQuality(value: unknown, base: ContentQualityConfig): ContentQualityConfig {
  const source = section(value);
  const surfaces = section(source.surfaces);
  const mergedSurfaces = { ...base.surfaces };
  for (const surface of SURFACES) {
    if (Object.hasOwn(surfaces, surface)) {
      mergedSurfaces[surface] = enumValue(
        surfaces[surface],
        ["on", "off"] as const,
        mergedSurfaces[surface],
      );
    }
  }
  const rulesSource = section(source.rules);
  const rules = { ...base.rules };
  for (const [ruleId, level] of Object.entries(rulesSource)) {
    if (RULES_BY_ID[ruleId] === undefined) continue;
    if (typeof level === "string" && (RULE_LEVELS as readonly string[]).includes(level)) {
      rules[ruleId] = level as RuleLevel;
    }
  }
  const terminologySource = section(source.terminology);
  const terminology: Record<string, string[]> = {};
  for (const [term, variants] of Object.entries(base.terminology)) {
    terminology[term] = [...variants];
  }
  for (const [term, variants] of Object.entries(terminologySource)) {
    if (Array.isArray(variants)) {
      terminology[term] = variants.filter((entry): entry is string => typeof entry === "string");
    }
  }
  return {
    enabled: bool(source.enabled, base.enabled),
    surfaces: mergedSurfaces,
    rules,
    terminology,
    exclusions: strings(source.exclusions, base.exclusions),
    maxFindingsPerToolCall: budget(source.maxFindingsPerToolCall, base.maxFindingsPerToolCall),
    maxFindingsPerSession: budget(source.maxFindingsPerSession, base.maxFindingsPerSession),
    maxContentBytesPerCall: budget(source.maxContentBytesPerCall, base.maxContentBytesPerCall),
  };
}

const ROLES: readonly AgentRole[] = ["worker", "verify", "explore", "unknown"];
const POLICIES: readonly RolePolicy[] = [
  "isolated_write",
  "isolated_verify",
  "untouched",
  "blocked",
];

const HOOK_NAMES: readonly HookName[] = [
  "before_workspace_create",
  "after_workspace_create",
  "before_agent_start",
  "after_agent_finish",
  "before_reconcile",
  "after_reconcile",
  "on_conflict",
  "before_workspace_remove",
  "after_workspace_remove",
  "on_workspace_resume",
  "before_workspace_move",
  "after_workspace_move",
];

function hookDefinitions(value: unknown): HookDefinition[] | null {
  if (!Array.isArray(value)) return null;
  const hooks: HookDefinition[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.command !== "string" || entry.command.trim() === "") {
      continue;
    }
    const hook: HookDefinition = { command: entry.command };
    if (typeof entry.timeoutMs === "number") hook.timeoutMs = entry.timeoutMs;
    if (entry.onFailure === "abort" || entry.onFailure === "warn") hook.onFailure = entry.onFailure;
    hooks.push(hook);
  }
  return hooks;
}

function hooks(value: unknown): WorkspaceConfig["hooks"] {
  const source = section(value);
  const result: WorkspaceConfig["hooks"] = {};
  for (const name of HOOK_NAMES) {
    const definitions = hookDefinitions(source[name]);
    if (definitions !== null) result[name] = definitions;
  }
  return result;
}

function applyLayer(base: WorkspaceConfig, layer: Json): WorkspaceConfig {
  const layout = section(layer.layout);
  const naming = section(layer.naming);
  const relocation = section(layer.relocation);
  const provisioning = section(layer.provisioning);
  const retention = section(layer.retention);
  const rolePolicies = section(layer.rolePolicies);

  const policies = { ...base.rolePolicies };
  for (const role of ROLES) {
    if (Object.hasOwn(rolePolicies, role)) {
      policies[role] = enumValue(rolePolicies[role], POLICIES, policies[role]);
    }
  }
  const hooksLayer = section(layer.hooks);

  return {
    enabled: bool(layer.enabled, base.enabled),
    rolePolicies: policies,
    strict: bool(layer.strict, base.strict),
    adapter: enumValue(layer.adapter, ["auto", "off"] as const, base.adapter),
    layout: {
      root: text(layout.root, base.layout.root),
    },
    naming: {
      baseRef: baseRef(naming.baseRef, base.naming.baseRef),
    },
    relocation: { deferred: bool(relocation.deferred, base.relocation.deferred) },
    provisioning: {
      allowlist: strings(provisioning.allowlist, base.provisioning.allowlist),
      dependencyDirs: dependencyDirs(
        provisioning.dependencyDirs,
        base.provisioning.dependencyDirs ?? [],
      ),
      nodeModules: enumValue(
        provisioning.nodeModules,
        ["private", "clone", "symlink"] as const,
        base.provisioning.nodeModules,
      ),
    },
    hooks:
      Object.keys(hooksLayer).length === 0 ? base.hooks : { ...base.hooks, ...hooks(hooksLayer) },
    retention: {
      keepChangesets: bool(retention.keepChangesets, base.retention.keepChangesets),
      maxConcurrentChildren:
        typeof retention.maxConcurrentChildren === "number"
          ? retention.maxConcurrentChildren
          : base.retention.maxConcurrentChildren,
    },
    contentQuality: contentQuality(layer.contentQuality, base.contentQuality),
    debug: bool(layer.debug, base.debug),
  };
}

/**
 * Resolve the effective configuration: `defaultConfig`, then each settings layer in
 * precedence order (global before project). Layers without a `piWorkspaces` object are ignored.
 */
export function resolveConfig(...layers: readonly unknown[]): WorkspaceConfig {
  let config: WorkspaceConfig = { ...defaultConfig };
  for (const layer of layers) {
    const namespaced = configLayer(layer);
    if (namespaced !== null) config = applyLayer(config, namespaced);
  }
  return config;
}
