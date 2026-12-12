/**
 * Session workspace classification and the single runtime object of one Pi session
 * (PRD 4.1 and 4.2).
 *
 * Classification never guesses: a session is bound only when its recorded cwd is a registered
 * managed workspace that still exists. The primary checkout stays unbound and protected, and a
 * missing workspace produces a recovery notice instead of a silent fallback.
 */

import type { DelegationAdapter } from "./adapter/index.ts";
import type { PiNotice } from "./api.ts";
import type { WorkspaceConfig } from "./config.ts";
import type { SessionDirectory } from "./discovery.ts";
import type { ReconcileResult } from "./lifecycle/index.ts";
import { livenessReasons } from "./lifecycle/index.ts";
import type { Registry } from "./registry/index.ts";
import type { DelegationId, WorkspaceRecord } from "./types.ts";

export interface RuntimeRepository {
  id: string;
  commonDir: string;
  topLevel: string;
  primaryPath: string;
}

/** Where the session's recorded cwd places it. */
export type SessionBinding =
  | { kind: "managed"; workspace: WorkspaceRecord }
  | { kind: "primary"; primaryPath: string }
  | {
      kind: "missing";
      workspace: WorkspaceRecord | null;
      path: string | null;
      reasons: readonly string[];
    }
  | { kind: "unmanaged"; path: string }
  | { kind: "unavailable"; reason: string };

export interface LeaseBinding {
  workspaceId: string;
  generation: number;
}

/** Where the session directory Pi uses was derived from (PRD 4.2). */
export type SessionDirSource = "session-file" | "environment" | "settings";

/** Outcome of the one startup session-discovery run. */
export interface DiscoveryState {
  /** Session directory that was read; null when it could not be determined. */
  sessionDir: string | null;
  source: SessionDirSource | null;
  imported: number;
  skipped: number;
  /** Why discovery did not run or could not read the directory; null when it ran. */
  unavailable: string | null;
}

/** The one runtime object a session keeps; every hook reads from it. */
export interface RuntimeState {
  readonly config: WorkspaceConfig;
  readonly adapter: DelegationAdapter;
  readonly registry: Registry | null;
  readonly repository: RuntimeRepository | null;
  readonly reconcile: ReconcileResult | null;
  readonly stateDir: string;
  readonly sessionId: string;
  /**
   * Pi session directory resolved for this session (and whether Pi groups it per cwd); null when no
   * supported surface names one, in which case a conversation cannot be routed.
   */
  readonly sessionDirectory: SessionDirectory | null;
  /** Result of the startup session-discovery run; never null, so diagnostics can report it. */
  readonly discovery: DiscoveryState;
  binding: SessionBinding;
  lease: LeaseBinding | null;
  /** One-shot notices already emitted to the user or model. */
  readonly notified: Set<string>;
  /** Delegation results already reported; notification coalescing (PRD section 8). */
  readonly completed: Set<string>;
  /**
   * Completion events already handled, by their own identity (the tool call id of a result, or the
   * identity of a background message). A replay is decided before the native status is observed,
   * so it writes nothing and never overwrites the `running` mark of a continuation. Created on the
   * first completion, so a session that delegates nothing never allocates it.
   */
  handledEvents?: Set<string>;
  /**
   * Tail of the capture chain of each delegation: a completion queues behind the one already
   * capturing the same delegation, so overlapping completions supersede in order instead of leaving
   * two retained records behind. One Pi process serves one session, so this state is per process.
   */
  capturing?: Map<DelegationId, Promise<void>>;
}

export interface ClassificationInput {
  /** Cwd recorded by the session (a resume uses the recorded cwd). */
  cwd: string;
  primaryPath: string;
  workspaces: readonly WorkspaceRecord[];
  /** Workspace this conversation was last associated with, when the registry knows it. */
  associatedWorkspaceId?: string | null;
  pathExists: (path: string) => boolean;
}

/**
 * Classify a session start from the recorded cwd.
 *
 * Order matters: a conversation associated with a workspace that is gone, archived or missing
 * is a recovery case even when the cwd is the primary checkout; the guard then refuses writes.
 */
export function classifySessionCwd(input: ClassificationInput): SessionBinding {
  const associated =
    input.associatedWorkspaceId === undefined || input.associatedWorkspaceId === null
      ? null
      : (input.workspaces.find((workspace) => workspace.id === input.associatedWorkspaceId) ??
        null);

  if (associated !== null) {
    const reasons = livenessReasons(associated, (path) => input.pathExists(path));
    if (reasons.length > 0) {
      return { kind: "missing", workspace: associated, path: associated.path, reasons };
    }
  }

  const managed = input.workspaces.find((workspace) => workspace.path === input.cwd);
  if (managed !== undefined) {
    const reasons = livenessReasons(managed, (path) => input.pathExists(path));
    if (reasons.length === 0) return { kind: "managed", workspace: managed };
    return { kind: "missing", workspace: managed, path: managed.path, reasons };
  }

  if (input.cwd === input.primaryPath) {
    return { kind: "primary", primaryPath: input.primaryPath };
  }
  return { kind: "unmanaged", path: input.cwd };
}

export function boundNotice(workspace: WorkspaceRecord, generation: number): PiNotice {
  return {
    kind: "info",
    message: `pi-workspaces: bound to workspace ${workspace.displayName} (${workspace.path}); writer lease generation ${generation}.`,
  };
}

export function primaryNotice(associated: WorkspaceRecord | null): PiNotice {
  const association =
    associated === null
      ? ""
      : ` This conversation was last associated with workspace ${associated.displayName} (${associated.path}).`;
  return {
    kind: "warning",
    message: `pi-workspaces: this session started in the protected primary checkout, so no workspace exists yet and write-capable tools stay blocked until it is bound.${association} Opening Pi here is a normal start: send your first prompt and pi-workspaces creates and provisions a provisional workspace, takes its writer lease and routes the conversation there before the prompt runs once. Run /workspace to browse existing workspaces and conversations first. Read-only tools remain available.`,
  };
}

export function missingNotice(binding: Extract<SessionBinding, { kind: "missing" }>): PiNotice {
  const name = binding.workspace?.displayName ?? binding.path ?? "the recorded workspace";
  const reasons = binding.reasons.length === 0 ? "" : ` (${binding.reasons.join("; ")})`;
  return {
    kind: "warning",
    message: `pi-workspaces: the workspace recorded for this conversation is missing: ${name}${reasons}. Writes are blocked until it is restored; this session will not continue in another checkout. Recovery: open /workspace and press V for the recorded actions, restore the archived workspace with Enter on its recovery row (or git worktree add), or create a new workspace with N.`,
  };
}

export function unmanagedNotice(path: string, associated: WorkspaceRecord | null): PiNotice {
  const association =
    associated === null
      ? ""
      : ` The conversation's workspace is ${associated.displayName} (${associated.path}).`;
  return {
    kind: "warning",
    message: `pi-workspaces: ${path} is not a managed workspace, so writes are not isolated and no writer lease is held.${association} Open /workspace to manage workspaces, or press N there to create one.`,
  };
}

export function unavailableNotice(reason: string): PiNotice {
  return {
    kind: "warning",
    message: `pi-workspaces: workspace isolation is unavailable for this session (${reason}). The primary-checkout write guard is inactive because no protected checkout could be resolved.`,
  };
}

export function leaseConflictNotice(workspace: WorkspaceRecord): PiNotice {
  return {
    kind: "error",
    message: `pi-workspaces: workspace ${workspace.displayName} (${workspace.path}) is already leased by another live session. Writes are blocked to keep one active writer per workspace. Create a separate workspace with N in /workspace.`,
  };
}
