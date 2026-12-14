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

/** The workspace facts the moved messages name. */
