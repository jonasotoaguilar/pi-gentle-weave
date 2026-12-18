/**
 * Record the active conversation on its first real user turn.
 *
 * Starting Pi or routing a new conversation file is not a conversation: a header-only session is
 * never registered, so the panel cannot list an unnamed session that never started. The row and
 * its workspace association are written when a turn begins, with the real activity timestamp read
 * from the session file when it already has entries.
 */

import type { RuntimeState } from "../runtime.ts";
import { readSessionFacts } from "./title.ts";

export interface ActiveSessionContext {
  cwd: string;
  sessionManager: {
    getSessionFile(): string | null;
    getSessionName(): string | null;
  };
}

export interface RegisterActiveSessionInput {
  state: RuntimeState;
  ctx: ActiveSessionContext;
}

/**
 * Upsert the current session row and, for a managed workspace, bind the association once. A
 * repeated turn refreshes file, name and activity without duplicating the association or touching
 * the identity outcome and creation time of an existing row.
 */
export async function registerActiveSession(input: RegisterActiveSessionInput): Promise<void> {
  const { state, ctx } = input;
  const registry = state.registry;
  const repository = state.repository;
  if (registry === null || repository === null) return;
  const file = ctx.sessionManager.getSessionFile();
  const name = ctx.sessionManager.getSessionName();
  const facts = await readSessionFacts(file);
  const lastActivityAt = facts?.started === true ? facts.lastActivityAt : Date.now();
  const existing = registry.sessions.get(state.sessionId);
  registry.sessions.upsert({
    id: state.sessionId,
    repositoryId: existing?.repositoryId ?? repository.id,
    file,
    name,
    meaningful: false,
    lastActivityAt,
  });
  if (state.binding.kind !== "managed") return;
  const workspaceId = state.binding.workspace.id;
  if (registry.associations.currentWorkspaceForSession(state.sessionId) !== workspaceId) {
    registry.associations.append({
      sessionId: state.sessionId,
      workspaceId,
      cwd: ctx.cwd,
    });
  }
  const workspace = registry.workspaces.get(workspaceId);
  const activity = Math.max(workspace?.lastActivityAt ?? 0, lastActivityAt);
  if (workspace === null || activity !== workspace.lastActivityAt) {
    registry.workspaces.touch(workspaceId, activity);
  }
}
