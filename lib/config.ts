import {
  type ContentQualityConfig,
  defaultContentQualityConfig,
} from "./content-quality/policy/profile.ts";
import { DEFAULT_PROVISIONING_ALLOWLIST } from "./provision/allowlist.ts";
import { DEFAULT_PROVISIONING_DEPENDENCY_DIRS } from "./provision/dependency-dirs.ts";
import type { AgentRole, RolePolicy } from "./types.ts";

export type { ContentQualityConfig } from "./content-quality/policy/profile.ts";

export interface HookDefinition {
  command: string;
  timeoutMs?: number;
  /** "abort" stops the operation, "warn" records and continues. */
  onFailure?: "abort" | "warn";
}

export type HookName =
  | "before_workspace_create"
  | "after_workspace_create"
  | "before_agent_start"
  | "after_agent_finish"
  | "before_reconcile"
  | "after_reconcile"
  | "on_conflict"
  | "before_workspace_remove"
  | "after_workspace_remove"
  | "on_workspace_resume"
  | "before_workspace_move"
  | "after_workspace_move";

export interface WorkspaceConfig {
  /** Root isolation enabled. */
  enabled: boolean;
  rolePolicies: Record<AgentRole, RolePolicy>;
  /** Block (instead of warn about) detectable unsupported write-capable delegation. */
  strict: boolean;
  adapter: "auto" | "off";
  layout: {
    /**
     * Directory that holds every project's worktrees, as `<root>/<project>/<slug>-<short-id>` and
     * `<root>/<project>/.workers/<id>`. Absolute, or relative to the primary checkout's parent.
     */
    root: string;
  };
  naming: {
    /** Base for new workspaces: explicit ref, or null for the repository's configured base. */
    baseRef: string | null;
  };
  relocation: { deferred: boolean };
  provisioning: {
    /** Repository-relative ignored files/globs that may be copied privately into new workspaces. */
    allowlist: string[];
    /**
     * Safe basenames of ignored dependency directories auto-detected at any depth in a source
     * worktree. Optional only for synthetic configs that omit it; the defaults always set it.
     */
    dependencyDirs?: string[];
    nodeModules: "private" | "clone" | "symlink";
  };
  hooks: Partial<Record<HookName, HookDefinition[]>>;
  retention: { keepChangesets: boolean; maxConcurrentChildren: number };
  /** Content Quality policy (proposal section 8.3); defaults always set every field. */
  contentQuality: ContentQualityConfig;
  debug: boolean;
}

export const defaultConfig: WorkspaceConfig = {
  enabled: true,
  rolePolicies: {
    worker: "isolated_write",
    verify: "untouched",
    explore: "untouched",
    unknown: "untouched",
  },
  strict: true,
  adapter: "auto",
  layout: {
    root: ".pi-worktrees",
  },
  naming: {
    baseRef: null,
  },
  relocation: { deferred: true },
  provisioning: {
    allowlist: [...DEFAULT_PROVISIONING_ALLOWLIST],
    dependencyDirs: [...DEFAULT_PROVISIONING_DEPENDENCY_DIRS],
    nodeModules: "symlink",
  },
  hooks: {},
  retention: { keepChangesets: true, maxConcurrentChildren: 4 },
  contentQuality: {
    ...defaultContentQualityConfig,
    surfaces: { ...defaultContentQualityConfig.surfaces },
    rules: { ...defaultContentQualityConfig.rules },
    terminology: { ...defaultContentQualityConfig.terminology },
    exclusions: [...defaultContentQualityConfig.exclusions],
  },
  debug: false,
};
