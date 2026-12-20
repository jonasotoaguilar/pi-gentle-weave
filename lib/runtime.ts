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
import type { RequirementsResult } from "./requirements.ts";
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

/** Why a session is due to move (or enter) a workspace after the current tool call. */
export type PendingMoveKind = "created" | "resume" | "enter";

/**
 * Plain-data intent recorded by the ODD write route (I3) and consumed by the move (I4):
 * which workspace, which ODD, and the tool call that caused it. Nothing switches the
 * session while this is only recorded.
 */
export interface PendingMove {
  workspaceId: string;
  /** Repository-relative ODD path, or null for a plain enter into a workspace. */
  oddPath: string | null;
  kind: PendingMoveKind;
  toolCallId: string;
  /** Epoch milliseconds when the move was recorded. */
  at: number;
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
  /**
   * Gentle Shell requirement verdict (I9), recorded by bootstrap on both state paths and
   * refreshed at `before_agent_start`. Optional only because test-constructed states never
   * probe; absent means "not probed", which consumers treat as available.
   */
  requirements?: RequirementsResult;
  binding: SessionBinding;
  /** Writer leases held by this session, by workspace id (home plus extras; see `lease-set.ts`). */
  leases: Map<string, number>;
  /** Pending session move recorded by the ODD write route; null when no move is due. */
  pendingMove: PendingMove | null;
  /** Model-facing notes kept per tool call id until its `tool_result` is patched. */
  toolNotes: Map<string, string>;
  /** Canonical worktree roots already registered with Gentle Shell for this session. */
  registeredRoots: Set<string>;
  /** One-shot notices already emitted to the user or model. */
  readonly notified: Set<string>;
  /** Delegation results already reported; notification coalescing (PRD section 8). */
  readonly completed: Set<string>;
  /** Realpaths of the worktrees seen at session start and after each adoption scan (I6 baseline). */
  knownWorktrees?: Set<string>;
  /** A `bash` tool call ran since the last settled turn; gates the adoption scan (I6). */
  bashTouched?: boolean;
  /** Any tool call ran since the last settled turn; gates the adoption scan for primary sessions (I6). */
  toolTouched?: boolean;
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
  /**
   * Delegations created by an intercepted launch, keyed by the launch's tool call id, until the
   * native task id arrives or the host reports the call never executed. Created on the first
   * intercepted launch so a session that delegates nothing never allocates it.
   */
  pendingLaunches?: Map<string, PendingDelegationLaunch>;
  /**
   * Native task id targeted by a `subagent_cancel` call, keyed by its tool call id until the
   * tool result confirms or rejects the cancellation. Created on the first cancel.
   */
  pendingCancels?: Map<string, string>;
  /**
   * Persisted `gentle-agents.result` custom message entries already scanned at
   * `before_agent_start`, by entry id, so an idle background completion is processed once.
   */
  processedIdleCompletions?: Set<string>;
  /**
   * Retained-result blocks of idle background completions, keyed by message timestamp and task id,
   * so the request-local `context` hook can append the block to the model's result message.
   */
  backgroundBlocks?: Map<string, string>;
}

/** Correlation state of one intercepted launch awaiting its native task id. */
export interface PendingDelegationLaunch {
  /** Delegations created by the launch, in launch-entry order. */
  delegationIds: DelegationId[];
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
 * is a recovery case even when the cwd is the primary checkout; the write route then restores
 * or recreates the workspace on demand instead of refusing the write.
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

  if (input.cwd === input.primaryPath) {
    return { kind: "primary", primaryPath: input.primaryPath };
  }

  const managed = input.workspaces.find((workspace) => workspace.path === input.cwd);
  if (managed !== undefined) {
    const reasons = livenessReasons(managed, (path) => input.pathExists(path));
    if (reasons.length === 0) return { kind: "managed", workspace: managed };
    return { kind: "missing", workspace: managed, path: managed.path, reasons };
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
    kind: "info",
    message: `pi-workspaces: you are in the primary checkout, which stays read-only.${association} Write an ODD under odd/tasks/ and pi-workspaces creates or reuses its workspace and moves this conversation there.`,
  };
}

/**
 * A missing or closed recorded workspace is recovered on demand (restored or recreated by the
 * write route), so the notice is informational only: it neither warns nor blocks, and it names
 * no human command for the agent to run.
 */
export function missingNotice(binding: Extract<SessionBinding, { kind: "missing" }>): PiNotice {
  const name = binding.workspace?.displayName ?? binding.path ?? "the recorded workspace";
  const reasons = binding.reasons.length === 0 ? "" : ` (${binding.reasons.join("; ")})`;
  const closed = binding.workspace?.closed === true;
  const situation = closed ? "is closed" : "is missing";
  return {
    kind: "info",
    message: `pi-workspaces: the workspace recorded for this conversation ${situation}: ${name}${reasons}. It is restored automatically when you write there; writing an ODD under odd/tasks/ creates or reuses a workspace for this session.`,
  };
}

export function unmanagedNotice(path: string, associated: WorkspaceRecord | null): PiNotice {
  const association =
    associated === null
      ? ""
      : ` The conversation's workspace is ${associated.displayName} (${associated.path}).`;
  return {
    kind: "warning",
    message: `pi-workspaces: ${path} is not a managed workspace, so writes are not isolated and no writer lease is held.${association} Write an ODD under odd/tasks/ to get a workspace.`,
  };
}

export function unavailableNotice(reason: string): PiNotice {
  return {
    kind: "warning",
    message: `pi-workspaces: workspace isolation is unavailable for this session (${reason}). The primary-checkout write guard is inactive because no protected checkout could be resolved.`,
  };
}

/** Identity of the session that holds a workspace a caller wanted to write in. */
export interface LeaseHolderSummary {
  ownerSessionId: string;
  ownerPid: number;
}

/**
 * The one wording for a workspace someone else is writing in. The bootstrap conflict notice and the
 * switch that lands on a taken workspace say the same thing, so a user never reads two versions of
 * the same fact.
 */
export function blockedWritesMessage(
  displayName: string,
  holder: LeaseHolderSummary | null,
): string {
  const who =
    holder === null
      ? `${displayName} has no writer lease`
      : `${displayName} is held by session ${holder.ownerSessionId} (pid ${holder.ownerPid})`;
  return `pi-workspaces: ${who}, so writes are blocked there. Write an ODD under odd/tasks/ to get a separate workspace.`;
}

export function leaseConflictNotice(
  workspace: WorkspaceRecord,
  holder: LeaseHolderSummary | null = null,
): PiNotice {
  return { kind: "error", message: blockedWritesMessage(workspace.displayName, holder) };
}
