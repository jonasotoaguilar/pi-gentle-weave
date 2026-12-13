/**
 * Conversation moves between existing workspaces (PRD 4.2).
 *
 * A move records a new association and nothing else: source files, commits and uncommitted changes
 * stay where they are, the previous association stays in history, and the model is told once that
 * earlier file reads and absolute paths are stale.
 */

import { WorkspaceNotFoundError } from "../lifecycle/index.ts";
import type { Registry } from "../registry/index.ts";
import { getLease, isOwnerAlive, isProcessAlive } from "../registry/index.ts";
import type { PendingMove } from "../runtime.ts";
import type { SessionAssociation, SessionId, WorkspaceId, WorkspaceRecord } from "../types.ts";
import { errorMessage, pathExists } from "./paths.ts";

/** User-visible payload of a moved conversation; the paths, state and staleness are explicit. */
export interface StaleContextNotice {
  type: "workspace_context_moved";
  fromWorkspaceId: WorkspaceId;
  toWorkspaceId: WorkspaceId;
  fromPath: string;
  toPath: string;
  /** Facts that stay in the source workspace because nothing was copied or merged. */
  preserved: string[];
  staleAbsolutePaths: true;
  message: string;
}

export interface StaleContextInput {
  fromWorkspaceId: WorkspaceId;
  toWorkspaceId: WorkspaceId;
  fromPath: string;
  toPath: string;
  preserved?: readonly string[];
}

const PRESERVED_IN_SOURCE = [
  "the source branch and its commits",
  "uncommitted changes in the source workspace",
  "the conversation association history",
];

/** The exact user-visible notice emitted after a conversation moves. */
export function staleContextNotice(input: StaleContextInput): StaleContextNotice {
  const preserved = [...(input.preserved ?? PRESERVED_IN_SOURCE)];
  const message =
    `The conversation moved from ${input.fromPath} to ${input.toPath}. ` +
    `Nothing was copied or merged: files, commits and uncommitted changes stay in ${input.fromPath}. ` +
    "Previous file reads and absolute paths recorded before the move are stale; re-read any file " +
    `you still need before relying on it. Preserved in the source workspace: ${preserved.join(", ")}.`;
  return {
    type: "workspace_context_moved",
    fromWorkspaceId: input.fromWorkspaceId,
    toWorkspaceId: input.toWorkspaceId,
    fromPath: input.fromPath,
    toPath: input.toPath,
    preserved,
    staleAbsolutePaths: true,
    message,
  };
}

export interface MoveConversationInput {
  sessionId: SessionId;
  fromWorkspaceId: WorkspaceId;
  toWorkspaceId: WorkspaceId;
  registry: Registry;
}

export interface MoveConversationResult {
  moved: boolean;
  reason: string;
  /** Association recorded by the move; null when the move was refused. */
  association: SessionAssociation | null;
  /** Context event telling the model what is stale; null when nothing moved. */
  contextEvent: StaleContextNotice | null;
}

export async function moveConversation(
  input: MoveConversationInput,
): Promise<MoveConversationResult> {
  const from = input.registry.workspaces.get(input.fromWorkspaceId);
  if (from === null) throw new WorkspaceNotFoundError(input.fromWorkspaceId);
  const to = input.registry.workspaces.get(input.toWorkspaceId);
  if (to === null) throw new WorkspaceNotFoundError(input.toWorkspaceId);

  if (input.registry.sessions.get(input.sessionId) === null) {
    return refuseWith(
      `session ${input.sessionId} is not registered, so it has no conversation to move`,
    );
  }

  const refusal = refuse(input, from, to);
  if (refusal !== null) return refusal;
  if (!(await pathExists(to.path))) {
    return refuseWith(`the target workspace directory ${to.path} does not exist`);
  }

  const association = input.registry.associations.append({
    sessionId: input.sessionId,
    workspaceId: to.id,
    cwd: to.path,
  });
  return {
    moved: true,
    reason: `the conversation is now associated with workspace ${to.displayName}; source work stays in ${from.path}`,
    association,
    contextEvent: staleContextNotice({
      fromWorkspaceId: from.id,
      toWorkspaceId: to.id,
      fromPath: from.path,
      toPath: to.path,
    }),
  };
}

function refuse(
  input: MoveConversationInput,
  from: WorkspaceRecord,
  to: WorkspaceRecord,
): MoveConversationResult | null {
  if (from.id === to.id)
    return refuseWith("the conversation is already associated with that workspace");
  const current = input.registry.associations.currentWorkspaceForSession(input.sessionId);
  if (current !== from.id) {
    return refuseWith(
      `the current association is ${current ?? "unset"}, not ${from.id}, so the source is not the source of this move`,
    );
  }
  if (to.kind !== "root") {
    return refuseWith(
      `workspace ${to.id} is a ${to.kind} child workspace that belongs to one delegation attempt`,
    );
  }
  if (to.lifecycle === "archived" || to.lifecycle === "missing") {
    return refuseWith(
      `the target workspace ${to.id} is ${to.lifecycle}, so it must be resumed first`,
    );
  }
  if (to.creationState !== "created") {
    return refuseWith(`the target workspace ${to.id} was never fully created`);
  }
  if (from.repositoryId !== to.repositoryId) {
    return refuseWith("the target workspace belongs to another repository");
  }
  return leaseRefusal(input, to);
}

/** The target writer lease must be acquirable: a live or unverifiable owner refuses the move. */
function leaseRefusal(
  input: MoveConversationInput,
  to: WorkspaceRecord,
): MoveConversationResult | null {
  let lease: ReturnType<typeof getLease>;
  try {
    lease = getLease(to.id, { dbPath: input.registry.dbPath });
  } catch (error) {
    return refuseWith(`the target lease state is unknown: ${errorMessage(error)}`);
  }
  if (lease === null) return null;
  if (lease.ownerSessionId === input.sessionId) return null;
  const alive = isOwnerAlive({ pid: lease.ownerPid, startMarker: lease.ownerStartMarker });
  if (alive) {
    return refuseWith(
      `the target workspace ${to.id} is leased by session ${lease.ownerSessionId} (pid ${lease.ownerPid})`,
    );
  }
  if (lease.ownerPid > 0 && isProcessAlive(lease.ownerPid)) {
    return refuseWith(
      `the target workspace ${to.id} is leased by pid ${lease.ownerPid}, whose process state cannot be verified`,
    );
  }
  return null;
}

function refuseWith(reason: string): MoveConversationResult {
  return { moved: false, reason, association: null, contextEvent: null };
}

/** Block returned by the pending-move gate: ending the batch is the accepted turn end (I4). */
export interface PendingMoveGateResult {
  block: true;
  reason: string;
  terminate: true;
}

export interface PendingMoveGateInput {
  pendingMove: PendingMove | null;
  toolCallId: string;
  /** Absolute path of the workspace the session is moving to; named in the one-line reason. */
  targetPath: string;
}

/**
 * Gate for tool calls made while a session move is pending (I4): every call except the one that
 * recorded the move is blocked with `terminate: true`, so the turn ends at the current batch and
 * nothing else runs in the old workspace once a move is due.
 */
export function gatePendingMoveToolCall(input: PendingMoveGateInput): PendingMoveGateResult | null {
  if (input.pendingMove === null) return null;
  if (input.toolCallId === input.pendingMove.toolCallId) return null;
  return {
    block: true,
    terminate: true,
    reason:
      `pi-workspaces: the session is moving to ${input.targetPath}; ` +
      "this tool call is blocked and the turn ends while the move finishes, then work continues in the new workspace.",
  };
}

/** The workspace facts the moved messages name. */
export interface MovedWorkspaceSummary {
  displayName: string;
  path: string;
  branch: string | null;
}

/** The one user notice after a successful move (I5): always `info`, never `warning`. */
export function movedNotice(input: { workspace: MovedWorkspaceSummary; oddPath: string | null }): {
  kind: "info";
  message: string;
} {
  const branch = input.workspace.branch ?? input.workspace.displayName;
  const subject = input.oddPath ?? input.workspace.path;
  return {
    kind: "info",
    message:
      `pi-workspaces: moved to ${input.workspace.displayName} (${input.workspace.path}) ` +
      `on branch ${branch} for ${subject}.`,
  };
}

/**
 * The model-facing text of the moved custom message (I5): it states the new cwd, the branch and
 * the ODD location, and carries the stale-context wording of `staleContextNotice` so earlier
 * reads and absolute paths are not trusted after the move.
 */
export function movedModelMessage(input: {
  workspace: MovedWorkspaceSummary;
  oddPath: string | null;
  fromPath: string;
  fromWorkspaceId?: string | undefined;
  toWorkspaceId?: string | undefined;
}): string {
  const branch = input.workspace.branch ?? input.workspace.displayName;
  const oddSubject = input.oddPath ?? input.workspace.path;
  const stale = staleContextNotice({
    fromWorkspaceId: input.fromWorkspaceId ?? input.toWorkspaceId ?? "primary",
    toWorkspaceId: input.toWorkspaceId ?? input.fromWorkspaceId ?? input.workspace.displayName,
    fromPath: input.fromPath,
    toPath: input.workspace.path,
  }).message;
  return (
    `pi-workspaces: the session moved to ${input.workspace.path} on branch ${branch}; ` +
    `your working directory is now ${input.workspace.path} and the ODD file ${oddSubject} is there. ` +
    `Continue working in the new workspace. ${stale}`
  );
}
