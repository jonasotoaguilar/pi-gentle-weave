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
import type { PiCommandContext, PiContext, PiNotice, PiReplacedContext } from "./api.ts";
import { routedSessionDirectory } from "./discovery.ts";
import { newId } from "./ids.ts";
import { acquireExtraLease, holdsLease, homeLease } from "./lease-set.ts";
import {
  acquireLease,
  type LeaseOwner,
  processStartMarker,
  releaseLease,
  transferLease,
} from "./registry/index.ts";
import type { RuntimeState } from "./runtime.ts";
import { movedModelMessage, movedNotice, writeRoutedSessionFile } from "./session/index.ts";

/**
 * Session ids this process routed. The bootstrap of such a session already knows its workspace:
 * the route recorded the association and took the lease, so it must not re-announce either.
 */
const routedSessions = new Set<string>();

/**
 * Session ids whose bootstrap already ran in this process. A switch that throws after Pi tore the
 * old session down can only release the reservation its replacement never used when the
 * replacement is known not to have booted.
 */
const startedSessions = new Set<string>();

function markRoutedSession(sessionId: string): void {
  routedSessions.add(sessionId);
}

function forgetRoutedSession(sessionId: string): void {
  routedSessions.delete(sessionId);
}

/** Consume the route marker of a session that is starting; true only for a routed session. */
export function consumeRoutedSession(sessionId: string): boolean {
  startedSessions.add(sessionId);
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
}

/**
 * Start a new conversation in a managed workspace (PRD 4.6, S5; switch defects S1-S5).
 *
 * The routed session id owns the target's writer lease before Pi is asked to switch: a replacement
 * that boots without the lease runs in a workspace it cannot write in, and a lease left behind by a
 * switch that never happened blocks the workspace for as long as this process lives. When this
 * session already holds the target (a conversation started in the workspace it lives in), the lease
 * is handed over with `transferLease`, so it is never unowned in between and a takeover that already
 * happened is refused instead of overwritten. Every failure path gives the workspace back to the
 * session that keeps running.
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
  const startMarker = processStartMarker(process.pid);
  const replacement: LeaseOwner = { sessionId, pid: process.pid, startMarker };
  const self: LeaseOwner = { sessionId: state.sessionId, pid: process.pid, startMarker };

  // The lease the routed session owns once this call took it, and whether it came from this
  // session's own set, so a failure hands it back instead of only releasing it.
  let generation: number | null = null;
  let handedOver = false;
  let leaseFailure = "";
  let cleanupFailure = "";

  if (holdsLease(state, workspace.id)) {
    try {
      const lease = transferLease(workspace.id, state.sessionId, replacement, { dbPath });
      generation = lease.generation;
      handedOver = true;
      // The transfer bumped the generation: the old one is stale, and shutdown must not release
      // the new one behind the replacement's back.
      state.leases.delete(workspace.id);
    } catch (error) {
      return {
        ok: false,
        message: `pi-workspaces: the writer lease for ${workspace.displayName} could not be handed to the new conversation (${errorMessage(error)}), so nothing was switched.`,
      };
    }
  } else {
    try {
      const lease = acquireLease(workspace.id, replacement, { dbPath });
      generation = lease.generation;
    } catch (error) {
      return {
        ok: false,
        message: `pi-workspaces: the writer lease for ${workspace.displayName} could not be acquired (${errorMessage(error)}), so nothing was switched.`,
      };
    }
  }

  /** Detail for a message whose main outcome already failed; empty when nothing else failed. */
  const failureDetail = (): string => {
    const lease =
      leaseFailure === "" ? "" : ` The writer lease could not be handed back (${leaseFailure}).`;
    const cleanup =
      cleanupFailure === ""
        ? ""
        : ` The abandoned conversation could not be cleaned up (${cleanupFailure}).`;
    return `${lease}${cleanup}`;
  };

  /**
   * Give the workspace back when nothing started: hand it to this session again when it came from
   * this session, or release the reservation. The lease is never left to a session that never ran.
   */
  const giveBack = (): void => {
    const held = generation;
    if (held === null) return;
    generation = null;
    try {
      if (handedOver) {
        const back = transferLease(workspace.id, sessionId, self, { dbPath });
        state.leases.set(workspace.id, back.generation);
      } else {
        releaseLease(workspace.id, held, { dbPath });
      }
    } catch (error) {
      leaseFailure = errorMessage(error);
      // The workspace belongs to someone else now; refuse writes here instead of promising them.
      state.leases.delete(workspace.id);
    }
  };

  const discard = async (file: string | null): Promise<void> => {
    forgetRoutedSession(sessionId);
    if (file !== null) await unlink(file).catch(() => undefined);
    try {
      // The association goes with the session row (ON DELETE CASCADE): the cancelled conversation
      // leaves nothing behind to pick in the panel.
      registry.sessions.removeMany([sessionId]);
    } catch (error) {
      cleanupFailure = errorMessage(error);
    }
  };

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
    giveBack();
    return {
      ok: false,
      message: `pi-workspaces: the routed session file could not be written (${errorMessage(error)}), so nothing was switched.${failureDetail()}`,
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
    giveBack();
    return {
      ok: false,
      message: `pi-workspaces: the conversation association could not be recorded (${errorMessage(error)}), so nothing was switched.${failureDetail()}`,
    };
  }

  // A routed session's bootstrap already owns its workspace, association and lease: it must not
  // announce the binding again or record a second association for the same conversation.
  markRoutedSession(sessionId);
  try {
    const outcome = await ctx.switchSession(routedFile);
    if (outcome.cancelled) {
      await discard(routedFile);
      giveBack();
      return {
        ok: false,
        message: `pi-workspaces: the switch to ${workspace.displayName} was cancelled, so nothing was started.${failureDetail()}`,
      };
    }
  } catch (error) {
    // Pi may throw after tearing the old session down. Unless the replacement already booted in
    // this process, the lease is a reservation for a session that never ran and must not outlive
    // this process: a live pid would otherwise hold the workspace against every other session.
    if (!startedSessions.has(sessionId)) {
      const held = generation;
      generation = null;
      if (held !== null) {
        try {
          releaseLease(workspace.id, held, { dbPath });
        } catch {
          // A newer owner took it: releasing would delete a lease that is no longer ours.
        }
      }
      await discard(routedFile);
    }
    return {
      ok: false,
      message: `pi-workspaces: the switch to ${workspace.displayName} failed (${errorMessage(error)}).`,
    };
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

        if (targetState === state) {
          // No replacement session bootstrapped: rebuild the binding minimally on this state.
          const acquired = acquireExtraLease(state, workspace.id);
          if (!acquired.ok) {
            leaseFailure = acquired.reason;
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
            const acquired = acquireExtraLease(targetState, workspace.id);
            if (!acquired.ok) leaseFailure = acquired.reason;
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
