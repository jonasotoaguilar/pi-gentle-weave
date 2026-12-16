/**
 * ODD write route (I3; specs S2, S3, S4, S10).
 *
 * Called from the extension's `tool_call` handler before the write guard: when it handles a
 * `write`/`edit` of an ODD path (or of a path inside a managed root from the primary checkout)
 * it redirects the write into the ODD's worktree by mutating `event.input.path` in place — Pi
 * copies that mutation into the executed tool (verified in `scripts/spikes/spike-extension.mjs`)
 * — registers the target root with Gentle Shell when it is outside the session root, records a
 * plain-data `pendingMove`, and keeps a model-facing note keyed by the tool call id. Nothing
 * switches the session here; the move itself is I4.
 *
 * Errors never throw out of the handler: a creation failure (or a live lease held by another
 * session, or an owner that must be restored) returns a block with the cause in `reason`.
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { acquireExtraLease } from "./lease-set.ts";
import { createOrReuseOddWorkspace } from "./lifecycle/odd-workspace.ts";
import { canonicalOddPath, isOddTaskPath } from "./odd/index.ts";
import { getLease, isOwnerAlive } from "./registry/index.ts";
import type { PendingMoveKind, RuntimeState } from "./runtime.ts";
import { findOddOwner } from "./session/bind.ts";
import type { LeaseRecord, WorkspaceRecord } from "./types.ts";

/** The slice of the host the route needs: Gentle Shell session-worktree registration (S10). */
export interface OddWriteHostPort {
  appendEntry?(type: string, data: unknown): void;
  emit?(name: string, data: unknown): void;
}

export interface RouteOddWriteInput {
  state: RuntimeState;
  toolName: string;
  /** The mutable `event.input` of the `tool_call` event; `path` is rewritten in place. */
  toolInput: unknown;
  toolCallId: string;
  /** Session cwd the tool path resolves against. */
  cwd: string;
  host: OddWriteHostPort;
}

export interface OddWriteRouteHandled {
  handled: true;
  block?: false;
  /** Pending-move kind, or "associate" when the session stays and only gains access. */
  kind: PendingMoveKind | "associate";
  workspaceId: string;
  /** Model-facing note when the call produced one (created ODDs announce it as a custom message). */
  note?: string;
  /** Registration failures swallowed on a best-effort basis, for the caller to notice. */
  registrationErrors: string[];
}

export interface OddWriteRouteBlocked {
  handled: true;
  block: true;
  reason: string;
  registrationErrors: string[];
}

export type OddWriteRouteResult = OddWriteRouteHandled | OddWriteRouteBlocked | undefined;

const SESSION_WORKTREE_ENTRY = "gentle-pi.session-worktree/v1";
const SESSION_WORKTREE_CHANGED = "gentle-pi:session-worktree-changed";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Canonicalize an absolute path through the realpath of its existing parent (a new file has none). */
function canonicalizeAbsolute(absolute: string): string {
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.push(basename(current));
      current = parent;
    }
  }
}

/** Repository-style relative path of `target` under `root`, or null when it is not inside. */
function relativeInside(root: string, target: string): string | null {
  const rel = relative(root, target);
  if (rel === "") return "";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

function isUsableRoot(workspace: WorkspaceRecord): boolean {
  return (
    workspace.kind === "root" &&
    workspace.creationState === "created" &&
    workspace.lifecycle !== "archived" &&
    workspace.lifecycle !== "missing"
  );
}

interface LocatedPath {
  /** Canonical absolute path of the write target. */
  absolute: string;
  /** Canonical repository-relative ODD path when the target is an ODD in some checkout. */
  oddPath: string | null;
  /** Managed root workspace containing the target, longest match wins. */
  containing: WorkspaceRecord | null;
  insidePrimary: boolean;
}

function locatePath(state: RuntimeState, cwd: string, rawPath: string): LocatedPath {
  const absolute = canonicalizeAbsolute(resolve(cwd, rawPath));
  const primary = canonicalizeAbsolute(state.repository?.primaryPath ?? cwd);
  const workspaces = (state.registry?.workspaces.list(
    state.repository === null ? {} : { repositoryId: state.repository.id },
  ) ?? []) as WorkspaceRecord[];

  let containing: WorkspaceRecord | null = null;
  let containingRoot = "";
  let containingRel: string | null = null;
  for (const workspace of workspaces) {
    if (!isUsableRoot(workspace)) continue;
    const root = canonicalizeAbsolute(workspace.path);
    const rel = relativeInside(root, absolute);
    if (rel !== null && rel !== "" && root.length > containingRoot.length) {
      containing = workspace;
      containingRoot = root;
      containingRel = rel;
    }
  }

  const primaryRel = relativeInside(primary, absolute);
  const insidePrimary = primaryRel !== null && primaryRel !== "";
  let oddPath: string | null = null;
  if (containingRel !== null && isOddTaskPath(containingRel)) {
    oddPath = canonicalOddPath(containingRel);
  } else if (primaryRel !== null && primaryRel !== "" && isOddTaskPath(primaryRel)) {
    oddPath = canonicalOddPath(primaryRel);
  }

  return { absolute, oddPath, containing, insidePrimary };
}

/** The target workspace's lease when a different live session holds it, else null. */
function liveOtherLease(state: RuntimeState, workspaceId: string): LeaseRecord | null {
  if (state.registry === null) return null;
  const lease = getLease(workspaceId, { dbPath: state.registry.dbPath });
  if (lease === null) return null;
  if (lease.ownerSessionId === state.sessionId) return null;
  if (!isOwnerAlive({ pid: lease.ownerPid, startMarker: lease.ownerStartMarker })) return null;
  return lease;
}

function leaseBlockReason(lease: LeaseRecord, oddPath: string | null, target: string): string {
  const subject = oddPath ?? target;
  return (
    `pi-workspaces: ${subject} is being worked in another session ` +
    `(session ${lease.ownerSessionId}, pid ${lease.ownerPid}); ` +
    `the ODD is being worked in another session, so this write is blocked. ` +
    `Wait for that session to finish or open /workspace to choose another workspace.`
  );
}

function restoreBlockReason(workspace: WorkspaceRecord, oddPath: string): string {
  return (
    `pi-workspaces: ${oddPath} belongs to workspace ${workspace.displayName} (${workspace.path}), ` +
    `whose ${workspace.lifecycle} workspace must be restored from /workspace before it can be written. ` +
    `Restore it from /workspace (or run git worktree add for its branch), then retry the write.`
  );
}

/**
 * Register a target root with Gentle Shell once per root per session, when the target is
 * outside the session cwd root. Failures are swallowed and returned for the caller to notice.
 */
function registerTarget(
  state: RuntimeState,
  host: OddWriteHostPort,
  cwd: string,
  workspace: WorkspaceRecord,
): string[] {
  const root = canonicalizeAbsolute(workspace.path);
  const sessionRoot = canonicalizeAbsolute(cwd);
  if (sessionRoot === root || relativeInside(root, sessionRoot) !== null) return [];
  state.registeredRoots ??= new Set<string>();
  if (state.registeredRoots.has(root)) return [];
  state.registeredRoots.add(root);
  const errors: string[] = [];
  try {
    host.appendEntry?.(SESSION_WORKTREE_ENTRY, {
      sessionId: state.sessionId,
      root,
      evidence: "pi-workspaces",
    });
  } catch (error) {
    errors.push(errorMessage(error));
  }
  try {
    host.emit?.(SESSION_WORKTREE_CHANGED, { sessionId: state.sessionId });
  } catch (error) {
    errors.push(errorMessage(error));
  }
  return errors;
}

/**
 * The note the model reads after its write was redirected: where the file really went, which branch
 * holds it, and the one thing it has to know to keep working — that the ODD lives in that worktree.
 */
function redirectedNote(targetPath: string, workspace: WorkspaceRecord): string {
  const branch = workspace.branch ?? workspace.displayName;
  return (
    `pi-workspaces: ODD worktree ready at ${workspace.path} (branch ${branch}). ` +
    `This write went to ${targetPath}; work on the ODD in that worktree.`
  );
}

/**
 * A handled write never moves the session: the file is written where the work belongs, the
 * worktree joins this session's workspaces so the panel lists the conversation under it, and the
 * tool output carries the note the model reads next.
 */
function finishHandled(
  input: RouteOddWriteInput,
  workspace: WorkspaceRecord,
  kind: PendingMoveKind,
  _oddPath: string | null,
  registrationErrors: string[],
  note: string,
): OddWriteRouteHandled {
  const { state } = input;
  // A freshly created ODD worktree is announced by the extension as its own transcript block
  // (`pi-workspaces.odd-worktree`); only entering an already existing one still notes the tool
  // result, because there the model is not the one that chose the path.
  if (kind !== "created") {
    state.toolNotes ??= new Map<string, string>();
    state.toolNotes.set(input.toolCallId, note);
  }
  recordSessionWorkspace(state, workspace);
  return {
    handled: true,
    kind,
    workspaceId: workspace.id,
    note,
    registrationErrors,
  };
}

/** Attach the worktree to this session; the previous association history is kept. */
function recordSessionWorkspace(
  state: RouteOddWriteInput["state"],
  workspace: WorkspaceRecord,
): void {
  const registry = state.registry;
  if (registry === null) return;
  try {
    // The association needs a session row; a session this process has not recorded yet gets the
    // minimal one, so the panel can list the conversation under the worktree it just wrote in.
    if (registry.sessions.get(state.sessionId) === null) {
      registry.sessions.upsert({
        id: state.sessionId,
        repositoryId: workspace.repositoryId,
        file: null,
        name: null,
        meaningful: false,
      });
    }
    registry.associations.append({
      sessionId: state.sessionId,
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
  } catch {
    // A registry that cannot record the association must not fail the write that was redirected.
  }
}

function blocked(reason: string): OddWriteRouteBlocked {
  return { handled: true, block: true, reason, registrationErrors: [] };
}

/** Redirect a handled write into `workspace` at `oddPath`: register first, then rewrite in place. */
function redirectTo(
  input: RouteOddWriteInput,
  toolInput: Record<string, unknown>,
  workspace: WorkspaceRecord,
  oddPath: string,
  kind: PendingMoveKind,
): OddWriteRouteResult {
  const registrationErrors = registerTarget(input.state, input.host, input.cwd, workspace);
  const targetPath = join(canonicalizeAbsolute(workspace.path), ...oddPath.split("/"));
  toolInput.path = targetPath;
  return finishHandled(
    input,
    workspace,
    kind,
    oddPath,
    registrationErrors,
    redirectedNote(targetPath, workspace),
  );
}

/**
 * Route one `write`/`edit` tool call. Returns `undefined` when the call is not this route's
 * business (the extension then runs the write guard as before); a handled result makes the
 * extension skip the guard for that call.
 */
export async function routeOddWrite(input: RouteOddWriteInput): Promise<OddWriteRouteResult> {
  const { state, toolName, toolInput } = input;
  if (state.config.enabled === false) return undefined;
  if (state.registry === null || state.repository === null) return undefined;
  if (toolName !== "write" && toolName !== "edit") return undefined;
  if (typeof toolInput !== "object" || toolInput === null) return undefined;
  const record = toolInput as Record<string, unknown>;
  if (typeof record.path !== "string") return undefined;

  const located = locatePath(state, input.cwd, record.path);
  const binding = state.binding;

  if (binding.kind === "primary") {
    return routeFromPrimary(input, record, located);
  }
  if (binding.kind === "managed") {
    return routeFromHome(input, record, located);
  }
  return undefined;
}

async function routeFromPrimary(
  input: RouteOddWriteInput,
  toolInput: Record<string, unknown>,
  located: LocatedPath,
): Promise<OddWriteRouteResult> {
  const { state } = input;

  // Rules 1 and 2: an ODD path written from the primary checkout.
  if (located.oddPath !== null && located.insidePrimary) {
    const owner = findOddOwner(
      state.registry as NonNullable<RuntimeState["registry"]>,
      state.repository?.id ?? "",
      located.oddPath,
    );
    if (owner !== null) {
      if (owner.lifecycle === "archived" || owner.lifecycle === "missing") {
        return blocked(restoreBlockReason(owner, located.oddPath));
      }
      const holder = liveOtherLease(state, owner.id);
      if (holder !== null)
        return blocked(leaseBlockReason(holder, located.oddPath, located.absolute));
      return redirectTo(input, toolInput, owner, located.oddPath, "resume");
    }
    return createAndRedirect(input, toolInput, located.oddPath);
  }

  // Rule 3: any file by absolute path inside a managed root workspace of this repository.
  if (located.containing !== null) {
    const workspace = located.containing;
    const holder = liveOtherLease(state, workspace.id);
    if (holder !== null)
      return blocked(leaseBlockReason(holder, located.oddPath, located.absolute));
    const registrationErrors = registerTarget(state, input.host, input.cwd, workspace);
    return finishHandled(
      input,
      workspace,
      "enter",
      located.oddPath ?? workspace.primaryOdd?.path ?? null,
      registrationErrors,
      redirectedNote(located.absolute, workspace),
    );
  }

  return undefined;
}

async function routeFromHome(
  input: RouteOddWriteInput,
  toolInput: Record<string, unknown>,
  located: LocatedPath,
): Promise<OddWriteRouteResult> {
  const { state } = input;
  if (state.binding.kind !== "managed") return undefined;
  const home = state.binding.workspace;
  if (located.oddPath === null) return undefined;

  const owner = findOddOwner(
    state.registry as NonNullable<RuntimeState["registry"]>,
    state.repository?.id ?? "",
    located.oddPath,
  );

  // The home workspace already owns this ODD: nothing to do.
  if (owner !== null && owner.id === home.id) return undefined;

  // Rule 4: an ODD owned by another workspace C. No move; a lease only when writing inside C.
  if (owner !== null) {
    const insideOther = located.containing !== null && located.containing.id === owner.id;
    if (!insideOther) return undefined;
    if (owner.lifecycle === "archived" || owner.lifecycle === "missing") {
      return blocked(restoreBlockReason(owner, located.oddPath));
    }
    const acquired = acquireExtraLease(state, owner.id);
    if (!acquired.ok) {
      return blocked(
        `pi-workspaces: ${acquired.reason}; the ODD is being worked in another session, ` +
          `so this write is blocked. Wait for that session to finish or open /workspace to choose another workspace.`,
      );
    }
    const registrationErrors = registerTarget(state, input.host, input.cwd, owner);
    const branch = owner.branch ?? owner.displayName;
    const note =
      `pi-workspaces: the file was written in ${located.absolute} on branch ${branch} ` +
      `in a worktree managed by pi-workspaces (${owner.path}). That worktree was registered ` +
      `with Gentle Shell for this session and an extra writer lease was taken, so you may read ` +
      `and edit there; the session stays in its current workspace and does not move.`;
    state.toolNotes ??= new Map<string, string>();
    state.toolNotes.set(input.toolCallId, note);
    return {
      handled: true,
      kind: "associate",
      workspaceId: owner.id,
      note,
      registrationErrors,
    };
  }

  // Rule 4: an ODD created here (the file does not exist yet and no owner exists).
  const insideHome = located.containing !== null && located.containing.id === home.id;
  if (!insideHome && !located.insidePrimary) return undefined;
  if (existsSync(located.absolute)) return undefined;
  return createAndRedirect(input, toolInput, located.oddPath);
}

/** Create (or reuse) the ODD's workspace from the default branch and redirect the write to it. */
async function createAndRedirect(
  input: RouteOddWriteInput,
  toolInput: Record<string, unknown>,
  oddPath: string,
): Promise<OddWriteRouteResult> {
  const { state } = input;
  let result: Awaited<ReturnType<typeof createOrReuseOddWorkspace>>;
  try {
    result = await createOrReuseOddWorkspace({
      registry: state.registry as NonNullable<RuntimeState["registry"]>,
      config: state.config,
      lockDir: state.stateDir,
      repoPath: state.repository?.primaryPath ?? input.cwd,
      oddPath,
    });
  } catch (error) {
    return blocked(
      `pi-workspaces: could not create the workspace for ${oddPath}: ${errorMessage(error)}. ` +
        `The write was not run; fix the cause and retry.`,
    );
  }
  if (result.needsRestore) {
    return blocked(restoreBlockReason(result.workspace, oddPath));
  }
  if (!result.created) {
    const holder = liveOtherLease(state, result.workspace.id);
    if (holder !== null) return blocked(leaseBlockReason(holder, oddPath, result.workspace.path));
    return redirectTo(input, toolInput, result.workspace, oddPath, "resume");
  }
  return redirectTo(input, toolInput, result.workspace, oddPath, "created");
}
