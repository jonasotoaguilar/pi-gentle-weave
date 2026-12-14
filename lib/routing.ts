/**
 * Conversation starts and resumption from `/workspace` (specs S2, S5).
 *
 * Starting a new conversation in a workspace and resuming a recorded conversation both switch the
 * session through the host's native switch. The ODD flow no longer moves a session: it redirects
 * the write into the ODD's worktree, so the pending-move machinery is gone.
 */

import { stat, unlink } from "node:fs/promises";
import type { PiCommandContext, PiContext, PiNotice, PiSessionReplacement } from "./api.ts";
import { routedSessionDirectory } from "./discovery.ts";
import { newId } from "./ids.ts";
import { getLease, isOwnerAlive } from "./registry/index.ts";
import { blockedWritesMessage, type RuntimeState } from "./runtime.ts";
import { writeRoutedSessionFile } from "./session/index.ts";

/**
 * Session ids this process routed. The bootstrap of such a session already knows its workspace:
 * the route recorded the association and took the lease, so it must not re-announce either.
 */
const routedSessions = new Set<string>();

function _markRoutedSession(sessionId: string): void {
  routedSessions.add(sessionId);
}

function _forgetRoutedSession(sessionId: string): void {
  routedSessions.delete(sessionId);
}

/** Consume the route marker of a session that is starting; true only for a routed session. */
export function consumeRoutedSession(sessionId: string): boolean {
  return routedSessions.delete(sessionId);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Show one notice, discarding the failure of a stale context. Pi invalidates the context captured
 * before a session replacement; losing a notice is better than throwing out of the routing path.
 */
function _safeNotify(ctx: PiContext, notice: PiNotice): void {
  try {
    ctx.ui.notify(notice.message, notice.kind);
  } catch {
    // A stale context cannot show UI; the outcome is still recorded in the registry and journal.
  }
}

export interface StartConversationInput {
  state: RuntimeState;
  /** The command context that owns `switchSession`. */
  ctx: PiCommandContext;
  /** Managed root workspace the conversation starts in. */
  workspaceId: string;
}

export interface StartConversationOutcome {
  ok: boolean;
  message: string;
  /**
   * Pi replaced the session and the context that asked is gone: the caller must not touch it, and
   * the replacement has already been told what it needs.
   */
  stale?: boolean;
}

/**
 * Start a new conversation in a managed workspace (PRD 4.6, S5; switch defects S1-S5).
 *
 * Two rules decide this function. Before Pi is asked, a workspace leased by another live session is
 * refused, so no conversation is created somewhere it cannot write. After Pi switched, the routed
 * session must own the workspace's writer lease, and the switch reports success only when it does.
 *
 * No lease is taken here on the routed session's behalf. Pi can throw after it tore the old session
 * down and after the replacement already booted, and it loads extensions without a module cache and
 * across a cwd change, so this function cannot tell a replacement that never started from one that
 * is running: any cleanup would risk deleting a live session's lease and its session file. The
 * replacement acquires its own lease in `bootstrapSession`, and a replacement that boots without one
 * is reported instead of being announced as a success.
 */
export async function startConversationInWorkspace(
  input: StartConversationInput,
): Promise<StartConversationOutcome> {
  const { state, ctx, workspaceId } = input;
  const registry = state.registry;
  if (registry === null) {
    return { ok: false, message: "pi-workspaces: the workspace registry is unavailable." };
  }
  const workspace = registry.workspaces.get(workspaceId);
  if (workspace === null) {
    return { ok: false, message: `pi-workspaces: workspace ${workspaceId} is unknown.` };
  }
  if (workspace.kind !== "root") {
    return {
      ok: false,
      message: `pi-workspaces: ${workspace.displayName} is a ${workspace.kind} worktree and never hosts a new conversation.`,
    };
  }
  if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
    return {
      ok: false,
      message: `pi-workspaces: ${workspace.displayName} is ${workspace.lifecycle}; restore it from the recovery group before starting a conversation there.`,
    };
  }
  const sessionDirectory = state.sessionDirectory;
  if (sessionDirectory === null) {
    return {
      ok: false,
      message:
        "pi-workspaces: no Pi session directory could be resolved for this session, so a conversation cannot be routed to that workspace.",
    };
  }

  const dbPath = registry.dbPath;
  const sessionId = newId();

  // Preflight: another session that is still alive owns this workspace, and a conversation started
  // there could only be announced as a success it cannot honour.
  const holder = getLease(workspace.id, { dbPath });
  if (
    holder !== null &&
    holder.ownerSessionId !== state.sessionId &&
    isOwnerAlive({ pid: holder.ownerPid, startMarker: holder.ownerStartMarker })
  ) {
    return {
      ok: false,
      message: `${blockedWritesMessage(workspace.displayName, holder)} Nothing was switched.`,
    };
  }

  let cleanupFailure = "";
  const discard = async (file: string): Promise<void> => {
    try {
      await unlink(file);
    } catch (error) {
      // A file that is already gone is removed, not a failure.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") cleanupFailure = errorMessage(error);
    }
    try {
      // The association goes with the session row (ON DELETE CASCADE): a cancelled conversation
      // leaves nothing behind to pick in the panel.
      registry.sessions.removeMany([sessionId]);
    } catch (error) {
      cleanupFailure =
        cleanupFailure === "" ? errorMessage(error) : `${cleanupFailure}; ${errorMessage(error)}`;
    }
  };
  /** Detail for a message whose main outcome already failed; empty when the cleanup was clean. */
  const cleanupDetail = (): string =>
    cleanupFailure === ""
      ? ""
      : ` The abandoned conversation could not be cleaned up (${cleanupFailure}).`;

  let routedFile: string;
  try {
    const written = await writeRoutedSessionFile({
      sessionDir: routedSessionDirectory({
        sessionDirectory,
        workspacePath: workspace.path,
      }),
      workspacePath: workspace.path,
      parentSessionFile: ctx.sessionManager.getSessionFile(),
      newId: () => sessionId,
    });
    routedFile = written.file;
  } catch (error) {
    return {
      ok: false,
      message: `pi-workspaces: the routed session file could not be written (${errorMessage(error)}), so nothing was switched.`,
    };
  }

  try {
    registry.sessions.upsert({
      id: sessionId,
      repositoryId: workspace.repositoryId,
      file: routedFile,
      name: null,
      meaningful: false,
    });
    registry.associations.append({
      sessionId,
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
  } catch (error) {
    await discard(routedFile);
    return {
      ok: false,
      message: `pi-workspaces: the conversation association could not be recorded (${errorMessage(error)}), so nothing was switched.${cleanupDetail()}`,
    };
  }

  let blockedHolder = "";
  // Whether Pi reached the replacement: `withSession` only runs after the new session booted, so it
  // is the one honest signal that the context captured above can no longer be used.
  let replacementBooted = false;
  let outcome: PiSessionReplacement;
  try {
    outcome = await ctx.switchSession(routedFile, {
      // The switch reported success, so the replacement is running: it owns the lease or writes
      // are blocked. The lease is read here, in the replacement own turn, because the context
      // captured above is stale. The notice comes from the replacement bootstrap conflict, so the
      // user reads one wording and not two; this call only decides what the command reports.
      withSession: async () => {
        replacementBooted = true;
        const lease = getLease(workspace.id, { dbPath });
        if (lease === null || lease.ownerSessionId !== sessionId) {
          blockedHolder = blockedWritesMessage(workspace.displayName, lease);
        }
      },
    });
    if (outcome.cancelled) {
      await discard(routedFile);
      return {
        ok: false,
        message: `pi-workspaces: the switch to ${workspace.displayName} was cancelled, so nothing was started.${cleanupDetail()}`,
      };
    }
  } catch (error) {
    // Pi may have thrown before or after tearing the old session down, and before or after the
    // replacement booted. Nothing here can tell those apart, so the world is left exactly as it is;
    // the replacement is the only context left to report to when it got that far, and the caller
    // is told so instead of reaching for a context Pi already invalidated.
    return {
      ok: false,
      message: `pi-workspaces: the switch to ${workspace.displayName} failed (${errorMessage(error)}).`,
      ...(replacementBooted ? { stale: true } : {}),
    };
  }

  if (blockedHolder !== "") {
    return { ok: false, message: blockedHolder, stale: true };
  }
  return {
    ok: true,
    message: `pi-workspaces: new conversation started in ${workspace.displayName} (${workspace.path}).`,
  };
}
/**
 * Resume an existing conversation by switching to the session file Pi recorded for it.
 *
 * Pi opens a session file that does not exist as a fresh session in `process.cwd()`, so a deleted
 * conversation would silently start somewhere else. The file is checked before Pi is asked: a
 * missing one is a refusal that switches nothing (S2).
 */
export async function resumeConversation(input: {
  ctx: PiCommandContext;
  sessionFile: string;
  label: string;
}): Promise<StartConversationOutcome> {
  if (!(await isRegularFile(input.sessionFile))) {
    return {
      ok: false,
      message: `pi-workspaces: the session file of ${input.label} is gone, so nothing was switched.`,
    };
  }
  // `withSession` only runs once the replacement booted: after that the context captured by the
  // caller is stale, so the caller must not reach for it to report the outcome.
  let replacementBooted = false;
  try {
    const outcome = await input.ctx.switchSession(input.sessionFile, {
      withSession: async () => {
        replacementBooted = true;
      },
    });
    if (outcome.cancelled) {
      return {
        ok: false,
        message: "pi-workspaces: the session switch was cancelled; nothing changed.",
      };
    }
    return { ok: true, message: `pi-workspaces: resumed conversation ${input.label}.` };
  } catch (error) {
    return {
      ok: false,
      message: `pi-workspaces: the conversation could not be resumed (${errorMessage(error)}).`,
      ...(replacementBooted ? { stale: true } : {}),
    };
  }
}

/** Whether `path` is an existing regular file; any stat failure is a no. */
async function isRegularFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

/** Argument that marks an internal move invocation of `/workspace`. */
