/**
 * Configuration loading from the supported Pi settings surface (PRD section 12).
 *
 * Pi merges global (`~/.pi/agent/settings.json`) and trusted project (`.pi/settings.json`)
 * settings; `pi.getSettings()` returns that merged object, and the launcher reads the same
 * surface through `SettingsManager`. The extension owns one namespaced key and merges it over
 * `defaultConfig` section by section. Unknown keys are ignored instead of failing the session.
 */

import {
  defaultConfig,
  type HookDefinition,
  type HookName,
  type WorkspaceConfig,
} from "../core/config.ts";
import type { AgentRole, RolePolicy } from "../core/types.ts";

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

function textOrNull(value: unknown, fallback: string | null): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : fallback;
}

function strings(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return fallback;
  return value.filter((entry): entry is string => typeof entry === "string");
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

const ROLES: readonly AgentRole[] = ["worker", "verify", "explore", "unknown"];
const POLICIES: readonly RolePolicy[] = [
  "isolated_write",
  "isolated_verify",
  "parent_readonly",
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
      provisionalDir: text(layout.provisionalDir, base.layout.provisionalDir),
      identifiedDirSuffix: text(layout.identifiedDirSuffix, base.layout.identifiedDirSuffix),
      childRoot: text(layout.childRoot, base.layout.childRoot),
    },
    naming: {
      provisionalBranchPrefix: text(
        naming.provisionalBranchPrefix,
        base.naming.provisionalBranchPrefix,
      ),
      baseRef: Object.hasOwn(naming, "baseRef")
        ? textOrNull(naming.baseRef, null)
        : base.naming.baseRef,
      renameBranchOnIdentify: bool(
        naming.renameBranchOnIdentify,
        base.naming.renameBranchOnIdentify,
      ),
    },
    relocation: { deferred: bool(relocation.deferred, base.relocation.deferred) },
    provisioning: {
      allowlist: strings(provisioning.allowlist, base.provisioning.allowlist),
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
