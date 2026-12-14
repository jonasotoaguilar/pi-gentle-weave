/**
 * Conversation starts and the pending ODD move (specs S2, S5).
 *
 * A session that starts in the primary checkout stays unbound: nothing is created for a prompt,
 * the write guard refuses writes there, and the first ODD write creates or reuses that ODD's
 * workspace and records a pending move. At `agent_settled` the move is dispatched through the
 * internal `/workspace __move <nonce>` command (an event handler has no `switchSession`), which
 * writes the routed session file with the history carried over, records the association, switches
 * the session into the workspace and tells user and model once.
 *
 * This module also starts a new conversation in a selected workspace at the user's request from
 * `/workspace`, and resumes an existing conversation by switching to its recorded session file.
 */

import { randomUUID } from "node:crypto";
import { stat, unlink } from "node:fs/promises";
import type {
  PiCommandContext,
  PiContext,
  PiNotice,
  PiReplacedContext,
  PiSessionReplacement,
} from "./api.ts";
import { routedSessionDirectory } from "./discovery.ts";
import { newId } from "./ids.ts";
import { acquireExtraLease, homeLease } from "./lease-set.ts";
import { getLease, isOwnerAlive, releaseLease } from "./registry/index.ts";
import { blockedWritesMessage, type RuntimeState } from "./runtime.ts";
import { movedModelMessage, movedNotice, writeRoutedSessionFile } from "./session/index.ts";

/**
 * Session ids this process routed. The bootstrap of such a session already knows its workspace:
 * the route recorded the association and took the lease, so it must not re-announce either.
 */
const routedSessions = new Set<string>();

function markRoutedSession(sessionId: string): void {
  routedSessions.add(sessionId);
}

function forgetRoutedSession(sessionId: string): void {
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
function safeNotify(ctx: PiContext, notice: PiNotice): void {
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
  try {
    const outcome = await input.ctx.switchSession(input.sessionFile);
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
const MOVE_ARGUMENT = "__move";

/**
 * Single-flight slot for a dispatched pending move. The nonce is set when `agent_settled`
 * dispatches the internal move command and cleared when it finishes, so a second
 * `agent_settled` while the command is in flight (or after it ran) cannot move twice.
 */
export interface MoveSlot {
  nonce: string | null;
}

export function createMoveSlot(): MoveSlot {
  return { nonce: null };
}

/** The internal command text submitted at `agent_settled` to reach a command context. */
export function moveCommand(nonce: string): string {
  return `/workspace ${MOVE_ARGUMENT} ${nonce}`;
}

/** The nonce of an internal `/workspace __move <nonce>` invocation, or null for a normal open. */
export function moveNonce(args: string): string | null {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (tokens.length !== 2 || tokens[0] !== MOVE_ARGUMENT) return null;
  return tokens[1] ?? null;
}

/** Whether a pending move may run at all: enabled, and bound to the primary checkout or a home. */
function moveEligible(state: RuntimeState): boolean {
  if (state.config.enabled === false) return false;
  return state.binding.kind === "primary" || state.binding.kind === "managed";
}

/** Whether the pending target already is the current home workspace. */
function isCurrentHome(state: RuntimeState, workspaceId: string): boolean {
  return state.binding.kind === "managed" && state.binding.workspace.id === workspaceId;
}

export interface DispatchPendingMoveInput {
  state: RuntimeState;
  slot: MoveSlot;
  /** Submit the internal move command, i.e. the host's `sendUserMessage`. */
  send: (command: string) => void;
}

/**
 * Dispatch the pending move at `agent_settled` through an internal command: an event handler has
 * no `switchSession`, so submit `/workspace __move <nonce>`. Exactly
 * once: the slot nonce is the in-flight flag. An unmanaged, `missing` or `unavailable` binding, a
 * disabled extension, or a target that already is the home clears the pending move silently.
 * Returns whether the command was dispatched.
 */
export function dispatchPendingMove(input: DispatchPendingMoveInput): boolean {
  const { state, slot } = input;
  const pending = state.pendingMove;
  if (pending === null) return false;
  if (!moveEligible(state) || isCurrentHome(state, pending.workspaceId)) {
    state.pendingMove = null;
    slot.nonce = null;
    return false;
  }
  if (slot.nonce !== null) return false;
  const nonce = randomUUID();
  slot.nonce = nonce;
  input.send(moveCommand(nonce));
  return true;
}

export interface PerformPendingMoveInput {
  state: RuntimeState;
  /** The command context that owns `switchSession`. */
  ctx: PiCommandContext;
  slot?: MoveSlot;
  /** Nonce of the move command being handled, when invoked through the slot. */
  nonce?: string;
  /** Live-state getter; after a real switch it yields the bootstrapped replacement state. */
  getState?: () => RuntimeState | null;
  steps?: MoveSteps;
}

export interface MoveSteps {
  writeRoutedSessionFile?: typeof writeRoutedSessionFile;
}

export interface PerformPendingMoveOutcome {
  ok: boolean;
  moved: boolean;
  message: string;
}

/**
 * Tell the model about the move without awaiting a turn: `triggerTurn: false`, because awaiting
 * a triggered turn inside `withSession` hangs. The failure is swallowed; the notice already told
 * the user, and losing the model message must not fail a completed switch.
 */
function sendMovedModelMessage(ctx: PiReplacedContext, content: string): void {
  const port = ctx as unknown as {
    sendMessage?: (
      message: { customType: string; content: string; display: boolean },
      options?: { triggerTurn?: boolean },
    ) => unknown;
  };
  try {
    const sent = port.sendMessage?.(
      { customType: "pi-workspaces/moved", content, display: true },
      { triggerTurn: false },
    );
    if (sent instanceof Promise) sent.catch(() => undefined);
  } catch {
    // A stale context cannot deliver; the switch already happened and the user was told.
  }
}

/**
 * Perform the pending move (I4, I5): write the routed session file for the target workspace with
 * the conversation history carried over, record the association, switch the session into it and,
 * inside `withSession`, rebuild the runtime binding for the target and tell user and model once.
 *
 * Rebinding reuses the bootstrap path after a real switch (the replacement session's
 * `session_start` already classified the target cwd, took its lease and recorded the session
 * because the routed marker was set); when no replacement state exists the binding is rebuilt
 * minimally on the live state: acquire the target home lease through the lease set, release the
 * previous home lease and set the binding. A cancelled or failed switch keeps the old binding,
 * clears the pending move (no blind retry) and notifies with the cause.
 */
export async function performPendingMove(
  input: PerformPendingMoveInput,
): Promise<PerformPendingMoveOutcome> {
  const { state, ctx } = input;
  const pending = state.pendingMove;
  if (pending === null) return { ok: true, moved: false, message: "" };

  let routedSessionId: string | null = null;
  const clear = (): void => {
    state.pendingMove = null;
    if (input.slot !== undefined) input.slot.nonce = null;
  };
  const fail = (reason: string, fromPath: string): PerformPendingMoveOutcome => {
    if (routedSessionId !== null) forgetRoutedSession(routedSessionId);
    clear();
    safeNotify(ctx, {
      kind: "error",
      message:
        `pi-workspaces: the session move failed: ${reason}. The session stays in ${fromPath}; ` +
        "nothing was switched and the pending move was cleared, so it will not retry on its own.",
    });
    return { ok: false, moved: false, message: reason };
  };

  const previousHome = state.binding.kind === "managed" ? state.binding.workspace : null;
  const fromPath =
    previousHome?.path ?? (state.binding.kind === "primary" ? state.binding.primaryPath : ctx.cwd);

  if (!moveEligible(state)) {
    clear();
    return { ok: false, moved: false, message: "" };
  }
  if (isCurrentHome(state, pending.workspaceId)) {
    clear();
    return { ok: true, moved: false, message: "" };
  }

  const registry = state.registry;
  if (registry === null)
    return fail("workspace isolation is unavailable for this session", fromPath);
  const workspace = registry.workspaces.get(pending.workspaceId);
  if (workspace === null) return fail(`workspace ${pending.workspaceId} is unknown`, fromPath);
  if (workspace.kind !== "root") {
    return fail(
      `${workspace.displayName} is a ${workspace.kind} worktree and cannot host a move`,
      fromPath,
    );
  }
  if (workspace.lifecycle === "archived" || workspace.lifecycle === "missing") {
    return fail(`${workspace.displayName} is ${workspace.lifecycle}`, fromPath);
  }
  const sessionDirectory = state.sessionDirectory;
  if (sessionDirectory === null) {
    return fail("no Pi session directory could be resolved for this session", fromPath);
  }

  const sessionId = newId();
  routedSessionId = sessionId;

  let routedFile: string;
  try {
    const written = await (input.steps?.writeRoutedSessionFile ?? writeRoutedSessionFile)({
      sessionDir: routedSessionDirectory({
        sessionDirectory,
        workspacePath: workspace.path,
      }),
      workspacePath: workspace.path,
      parentSessionFile: ctx.sessionManager.getSessionFile(),
      carryHistory: true,
      newId: () => sessionId,
    });
    routedFile = written.file;
  } catch (error) {
    return fail(`the routed session file could not be written (${errorMessage(error)})`, fromPath);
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
    return fail(
      `the conversation association could not be recorded (${errorMessage(error)})`,
      fromPath,
    );
  }
  markRoutedSession(sessionId);

  let moved = false;
  let leaseFailure: string | null = null;
  try {
    const outcome = await ctx.switchSession(routedFile, {
      withSession: async (replaced) => {
        moved = true;
        state.pendingMove = null;
        const live = input.getState?.() ?? null;
        const targetState = live ?? state;
        if (targetState !== state) targetState.pendingMove = null;
        // The replacement runtime bootstraps before this callback and takes the target lease under
        // the routed session's own id. The state read here can still be the previous session's, so
        // asking again with that id would fail against the session that was just born.
        const replacementHolds =
          getLease(workspace.id, { dbPath: registry.dbPath })?.ownerSessionId === sessionId;
        const takeLease = (target: RuntimeState): { ok: boolean; reason?: string } =>
          replacementHolds ? { ok: true } : acquireExtraLease(target, workspace.id);

        if (targetState === state) {
          // No replacement session bootstrapped: rebuild the binding minimally on this state.
          const acquired = takeLease(state);
          if (!acquired.ok) {
            leaseFailure = acquired.reason ?? "unknown";
          } else {
            if (previousHome !== null && previousHome.id !== workspace.id) {
              const generation = state.leases.get(previousHome.id);
              if (generation !== undefined) {
                try {
                  releaseLease(previousHome.id, generation, { dbPath: registry.dbPath });
                } catch {
                  // A fenced or already released lease must not mask a completed move.
                }
                state.leases.delete(previousHome.id);
              }
            }
            state.binding = { kind: "managed", workspace };
          }
        } else {
          // The replacement `session_start` bootstrapped this state: it already classified the
          // target cwd and took its lease. Top up a missing lease and binding if it could not.
          if (homeLease(targetState) === null) {
            const acquired = takeLease(targetState);
            if (!acquired.ok) leaseFailure = acquired.reason ?? "unknown";
          }
          if (
            targetState.binding.kind !== "managed" ||
            targetState.binding.workspace.id !== workspace.id
          ) {
            targetState.binding = { kind: "managed", workspace };
          }
        }

        if (leaseFailure !== null) {
          safeNotify(replaced, {
            kind: "error",
            message:
              `pi-workspaces: moved to ${workspace.displayName} (${workspace.path}), but its writer lease ` +
              `could not be acquired (${leaseFailure}); writes there stay blocked until it is available.`,
          });
          return;
        }
        safeNotify(replaced, movedNotice({ workspace, oddPath: pending.oddPath }));
        sendMovedModelMessage(
          replaced,
          movedModelMessage({
            workspace,
            oddPath: pending.oddPath,
            fromPath,
            fromWorkspaceId: previousHome?.id,
            toWorkspaceId: workspace.id,
          }),
        );
      },
    });
    if (outcome.cancelled && !moved) return fail("the session switch was cancelled", fromPath);
  } catch (error) {
    if (!moved) return fail(`the session switch failed (${errorMessage(error)})`, fromPath);
    // The session moved and was told; a failure after delivery is never replayed.
  }

  clear();
  return leaseFailure === null
    ? { ok: true, moved: true, message: "" }
    : { ok: false, moved: true, message: leaseFailure };
}
