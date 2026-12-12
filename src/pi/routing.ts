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
import { newId } from "../core/ids.ts";
import { createRootWorkspace } from "../core/lifecycle/index.ts";
import { provisionWorkspace } from "../core/provision/index.ts";
import { acquireLease, processStartMarker, releaseLease } from "../core/registry/index.ts";
import { writeRoutedSessionFile } from "../core/session/index.ts";
import type { WorkspaceRecord } from "../core/types.ts";
import type { PiCommandContext, PiContext, PiInputEvent, PiInputResult, PiNotice } from "./api.ts";
import { routedSessionDirectory } from "./discovery.ts";
import type { LeaseBinding, RuntimeState } from "./runtime.ts";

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
      : ` The provisional workspace ${workspace.displayName} (${workspace.path}) was left unused for /workspace-cleanup.`;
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
