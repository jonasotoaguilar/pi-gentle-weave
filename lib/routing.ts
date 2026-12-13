/**
 * Lazy first-prompt routing (PRD 4.1; specs S1, S2, S3, S8).
 *
 * A session that starts in the protected primary checkout stays unbound: nothing is created and the
 * write guard keeps every write-capable tool blocked. The first prompt that would start agent
 * execution is held here instead, and the internal `/workspace __route <nonce>` command does the
 * routing work. That indirection is the verified Pi 1.10 mechanism: an `input` handler can stop the
 * agent but has no `switchSession`, while a command handler has one and is reachable through
 * `pi.sendUserMessage("/workspace ...", { expandPromptTemplates: true })`.
 *
 * The route, in order: create and provision a provisional root workspace, take its writer lease for
 * the session id the routed session file will carry, write that session file into the Pi session
 * directory, record the association, switch the session into the workspace and deliver the held
 * prompt once inside `withSession`.
 *
 * Delivery is single-shot. The slot is cleared immediately before the prompt reaches Pi, and the
 * `delivered` flag is set at the same moment, so no failure path can send it twice: a failure before
 * delivery releases everything and tells the user the prompt was not sent, a failure during or after
 * delivery is reported as uncertain and never replayed. Nothing falls back to writing in the primary
 * checkout; the write guard stays in force in every failure path.
 */

import { randomUUID } from "node:crypto";
import type {
  PiCommandContext,
  PiContext,
  PiInputEvent,
  PiInputResult,
  PiNotice,
  PiReplacedContext,
} from "./api.ts";
import { routedSessionDirectory } from "./discovery.ts";
import { newId } from "./ids.ts";
import { acquireExtraLease, holdsLease, homeLease } from "./lease-set.ts";
import { createRootWorkspace } from "./lifecycle/index.ts";
import { provisionWorkspace } from "./provision/index.ts";
import { acquireLease, processStartMarker, releaseLease } from "./registry/index.ts";
import type { LeaseBinding, RuntimeState } from "./runtime.ts";
import { movedModelMessage, movedNotice, writeRoutedSessionFile } from "./session/index.ts";
import type { WorkspaceRecord } from "./types.ts";

/** Argument that marks an internal route invocation of `/workspace`. */
const ROUTE_ARGUMENT = "__route";

/** One prompt waiting to be routed, with the nonce that identifies its route command. */
export interface HeldPrompt {
  text: string;
  nonce: string;
}

/**
 * Single-flight slot. Holding one prompt at a time is what makes "never route twice" structural:
 * while a prompt is held, a second prompt is refused instead of being sent anywhere.
 */
export interface PromptSlot {
  held: HeldPrompt | null;
}

export function createPromptSlot(): PromptSlot {
  return { held: null };
}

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

/** The internal command text the `input` handler submits to reach a command context. */
export function routeCommand(nonce: string): string {
  return `/workspace ${ROUTE_ARGUMENT} ${nonce}`;
}

/** The nonce of an internal `/workspace __route <nonce>` invocation, or null for a normal open. */
export function routeNonce(args: string): string | null {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (tokens.length !== 2 || tokens[0] !== ROUTE_ARGUMENT) return null;
  return tokens[1] ?? null;
}

export const ROUTE_IN_FLIGHT_NOTICE: PiNotice = {
  kind: "warning",
  message:
    "pi-workspaces: a workspace is already being prepared for your previous prompt, so this prompt was NOT sent and did not run anywhere. Wait for the switch to finish, then send it again; run /workspace if it never finishes.",
};

export function routedNotice(workspace: WorkspaceRecord, generation: number): PiNotice {
  return {
    kind: "info",
    message: `pi-workspaces: created and provisioned workspace ${workspace.displayName} (${workspace.path}), took writer lease generation ${generation} and routed this conversation there. Your prompt was submitted once inside the workspace.`,
  };
}

export function routeFailedNotice(reason: string, workspace: WorkspaceRecord | null): PiNotice {
  const leftover =
    workspace === null
      ? ""
      : ` The provisional workspace ${workspace.displayName} (${workspace.path}) was left unused for the /workspace cleanup action (C).`;
  return {
    kind: "error",
    message: `pi-workspaces: ${reason}, so your prompt was NOT sent.${leftover} Nothing was written in the primary checkout; send the prompt again to retry, or run /workspace to choose a workspace first.`,
  };
}

export function routeUncertainNotice(workspace: WorkspaceRecord, reason: string): PiNotice {
  return {
    kind: "warning",
    message: `pi-workspaces: the prompt was handed to the new session in workspace ${workspace.displayName} (${workspace.path}), but delivery could not be confirmed (${reason}). It is NOT sent again automatically; check the conversation and resend it only if it is not there.`,
  };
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

export interface HoldInput {
  event: PiInputEvent;
  /** Live runtime of the session that received the input; null while disabled or unstarted. */
  state: RuntimeState | null;
  slot: PromptSlot;
  /** Submit the internal route command, i.e. the host's `sendUserMessage`. */
  send: (command: string) => void;
  notify: (notice: PiNotice) => void;
}

/**
 * Hold the first prompt that would start agent execution in the primary checkout and dispatch the
 * internal route command. Every other input continues untouched: extension messages, streaming
 * steers, empty input, a session that is not unbound in the primary checkout, and the disabled
 * extension all return undefined so Pi keeps its normal behavior.
 */
export function holdFirstPrompt(input: HoldInput): PiInputResult | undefined {
  const state = input.state;
  if (state === null || !state.config.enabled) return undefined;
  if (state.binding.kind !== "primary") return undefined;
  if (input.event.source === "extension") return undefined;
  if (input.event.streamingBehavior !== undefined) return undefined;
  if (input.event.text.trim() === "") return undefined;

  if (input.slot.held !== null) {
    input.notify(ROUTE_IN_FLIGHT_NOTICE);
    return { action: "handled" };
  }
  const nonce = randomUUID();
  input.slot.held = { text: input.event.text, nonce };
  input.send(routeCommand(nonce));
  return { action: "handled" };
}

/** Steps a test may replace to reach a failure the file system cannot produce on demand. */
export interface RouteSteps {
  acquireLease?: typeof acquireLease;
  writeRoutedSessionFile?: typeof writeRoutedSessionFile;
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
 * Start a new conversation in a managed workspace (PRD 4.6, S5).
 *
 * Same order as the first-prompt route, minus the held prompt: take the target's writer lease for
 * the session id the routed file will carry, write that file into the Pi session directory, record
 * the association and switch into it. The switch runs the documented replacement lifecycle, so the
 * old session's shutdown releases its lease before the replacement binds and takes the target's.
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

  const sessionId = newId();
  // A session already holding this workspace's lease (a conversation started in the workspace it is
  // bound to) needs no second acquisition: the replacement lifecycle releases that lease on
  // shutdown and the routed session takes it again on its own `session_start`.
  const alreadyHeld = holdsLease(state, workspace.id);
  let generation: number | null = null;
  if (!alreadyHeld) {
    try {
      const acquired = acquireLease(
        workspace.id,
        { sessionId, pid: process.pid, startMarker: processStartMarker(process.pid) },
        { dbPath: registry.dbPath },
      );
      generation = acquired.generation;
    } catch (error) {
      return {
        ok: false,
        message: `pi-workspaces: the writer lease for ${workspace.displayName} could not be acquired (${errorMessage(error)}), so nothing was switched.`,
      };
    }
  }
  const release = (): void => {
    if (generation !== null) releaseLease(workspace.id, generation, { dbPath: registry.dbPath });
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
    release();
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
    release();
    return {
      ok: false,
      message: `pi-workspaces: the conversation association could not be recorded (${errorMessage(error)}), so nothing was switched.`,
    };
  }

  try {
    const outcome = await ctx.switchSession(routedFile);
    if (outcome.cancelled) {
      release();
      return {
        ok: false,
        message: `pi-workspaces: the switch to ${workspace.displayName} was cancelled; nothing changed.`,
      };
    }
  } catch (error) {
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

/** Resume an existing conversation by switching to the session file Pi recorded for it. */
export async function resumeConversation(input: {
  ctx: PiCommandContext;
  sessionFile: string;
  label: string;
}): Promise<StartConversationOutcome> {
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

export interface RouteInput {
  state: RuntimeState;
  /** The command context that owns `switchSession`. */
  ctx: PiCommandContext;
  slot: PromptSlot;
  /** Nonce of the route command being handled. */
  nonce: string;
  steps?: RouteSteps;
}

/**
 * Route the held prompt into a new provisional workspace. Returns after the switch attempt; the
 * user is told either that the prompt ran in the workspace, that it was not sent, or that delivery
 * is uncertain — never that it was routed twice.
 */
export async function routeFirstPrompt(input: RouteInput): Promise<void> {
  const { state, ctx, slot } = input;
  const held = slot.held;
  if (held === null || held.nonce !== input.nonce) return;

  const registry = state.registry;
  const repository = state.repository;
  const sessionDirectory = state.sessionDirectory;
  const sessionId = newId();

  let created: WorkspaceRecord | null = null;
  let lease: LeaseBinding | null = null;

  /** Release what was acquired, drop the held prompt and say it was not sent. */
  const notSent = (reason: string): void => {
    if (lease !== null && registry !== null) {
      try {
        releaseLease(lease.workspaceId, lease.generation, { dbPath: registry.dbPath });
      } catch {
        // A lease that is already gone or fenced must not mask the routing failure.
      }
    }
    lease = null;
    forgetRoutedSession(sessionId);
    slot.held = null;
    safeNotify(ctx, routeFailedNotice(reason, created));
  };

  if (state.binding.kind !== "primary") {
    notSent("this session is no longer unbound in the primary checkout");
    return;
  }
  if (registry === null || repository === null) {
    notSent("workspace isolation is unavailable for this session");
    return;
  }
  if (sessionDirectory === null) {
    notSent(
      "the Pi session directory could not be determined, so the conversation cannot be routed to a workspace",
    );
    return;
  }

  let workspace: WorkspaceRecord;
  try {
    workspace = await createRootWorkspace({
      registry,
      config: state.config,
      lockDir: state.stateDir,
      repoPath: repository.primaryPath,
      provenance: "automatic",
    });
  } catch (error) {
    notSent(`the provisional workspace could not be created (${errorMessage(error)})`);
    return;
  }
  created = workspace;

  try {
    await provisionWorkspace({
      sourcePath: repository.primaryPath,
      workspacePath: workspace.path,
      allowlist: state.config.provisioning.allowlist,
      nodeModules: state.config.provisioning.nodeModules,
    });
  } catch (error) {
    notSent(`the workspace was created but provisioning failed (${errorMessage(error)})`);
    return;
  }

  let generation: number;
  try {
    const acquired = (input.steps?.acquireLease ?? acquireLease)(
      workspace.id,
      { sessionId, pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: registry.dbPath },
    );
    generation = acquired.generation;
    lease = { workspaceId: workspace.id, generation };
  } catch (error) {
    notSent(
      `the writer lease for ${workspace.displayName} could not be acquired (${errorMessage(error)})`,
    );
    return;
  }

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
    notSent(`the routed session file could not be written (${errorMessage(error)})`);
    return;
  }

  try {
    registry.sessions.upsert({
      id: sessionId,
      repositoryId: workspace.repositoryId,
      file: routedFile,
      name: null,
      meaningful: false,
    });
    registry.associations.append({ sessionId, workspaceId: workspace.id, cwd: workspace.path });
  } catch (error) {
    notSent(`the conversation association could not be recorded (${errorMessage(error)})`);
    return;
  }

  markRoutedSession(sessionId);

  let delivered = false;
  let notified = false;
  const uncertain = (reason: string, target: PiContext): void => {
    notified = true;
    safeNotify(target, routeUncertainNotice(workspace, reason));
  };

  try {
    const outcome = await ctx.switchSession(routedFile, {
      withSession: async (replaced) => {
        // From here the prompt belongs to the new session: clear the slot first so no path can
        // hand it to Pi a second time.
        delivered = true;
        slot.held = null;
        try {
          await replaced.sendUserMessage(held.text);
        } catch (error) {
          uncertain(`the new session could not accept it: ${errorMessage(error)}`, replaced);
          return;
        }
        notified = true;
        safeNotify(replaced, routedNotice(workspace, generation));
      },
    });
    if (outcome.cancelled && !delivered) {
      notSent("the session switch was cancelled");
    }
  } catch (error) {
    if (delivered) {
      // The prompt reached the new session; the failure after it is ambiguous, so it is never
      // replayed and the lease stays with the workspace.
      if (!notified)
        uncertain(`the session switch failed after delivery: ${errorMessage(error)}`, ctx);
      return;
    }
    notSent(`the session switch failed (${errorMessage(error)})`);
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
 * Dispatch the pending move at `agent_settled` through the same indirection as the first-prompt
 * route: an event handler has no `switchSession`, so submit `/workspace __move <nonce>`. Exactly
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
