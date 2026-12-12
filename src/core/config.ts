import type { AgentRole, RolePolicy } from "./types.ts";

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
    /** Parent of unnamed provisional workspaces, relative to the primary checkout's parent. */
    provisionalDir: string;
    /** Template for identified root workspaces: <parent>/<project>-worktrees/<slug>-<short-id>. */
    identifiedDirSuffix: string;
    /** Absolute or primary-parent-relative root for temporary child worktrees. */
    childRoot: string;
  };
  naming: {
    provisionalBranchPrefix: string;
    /** Base for new workspaces: explicit ref, or null for the repository's configured base. */
    baseRef: string | null;
    renameBranchOnIdentify: boolean;
  };
  relocation: { deferred: boolean };
  provisioning: {
    /** Repository-relative ignored files/globs that may be copied privately into new workspaces. */
    allowlist: string[];
    nodeModules: "private" | "clone" | "symlink";
  };
  hooks: Partial<Record<HookName, HookDefinition[]>>;
  retention: { keepChangesets: boolean; maxConcurrentChildren: number };
  debug: boolean;
}

export const defaultConfig: WorkspaceConfig = {
  enabled: true,
  rolePolicies: {
    worker: "isolated_write",
    verify: "isolated_verify",
    explore: "parent_readonly",
    unknown: "blocked",
  },
  strict: true,
  adapter: "auto",
  layout: {
    provisionalDir: ".pi-worktrees",
    identifiedDirSuffix: "-worktrees",
    childRoot: ".pi-worktrees/.children",
  },
  naming: {
    provisionalBranchPrefix: "workspace/",
    baseRef: null,
    renameBranchOnIdentify: false,
  },
  relocation: { deferred: true },
  provisioning: { allowlist: [], nodeModules: "private" },
  hooks: {},
  retention: { keepChangesets: true, maxConcurrentChildren: 4 },
  debug: false,
};
