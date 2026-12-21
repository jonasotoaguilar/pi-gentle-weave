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
import { bashWriteTargets } from "./bash-writes.ts";
import { primaryBranchFacts } from "./git/index.ts";
import { primaryBranchRefusal } from "./guard.ts";
import { acquireExtraLease, releaseExtraLease } from "./lease-set.ts";
import { leaseBlocker } from "./lifecycle/blockers.ts";
import { directoryExistsSync, lifecycleEnv, livenessReasons } from "./lifecycle/env.ts";
import { createOrReuseOddWorkspace } from "./lifecycle/odd-workspace.ts";
import { canonicalOddPath, isOddTaskPath } from "./odd/index.ts";
import { getLease } from "./registry/index.ts";
import type { PendingMoveKind, RuntimeState } from "./runtime.ts";
import { bindOdd, findOddOwner } from "./session/bind.ts";
import { type OwnLeaseProof, restoreArchivedWorkspace } from "./session/restore.ts";
import type { WorkspaceRecord } from "./types.ts";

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
  /** Current session file and visible name, so a row created here is never an unnamed stub. */
  sessionFile?: string | null;
  sessionName?: string | null;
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

/** A checkout root as stored (`raw`) and as canonicalized (`canonical`), for logical matching. */
interface LogicalRoot {
  raw: string;
  canonical: string;
}

/**
 * The logical (pre-realpath) form of `absolute` when it lies inside `root/odd`, or null.
 * In shared mode `<ws>/odd/tasks` is a symlink to the primary checkout, so realpathing a
 * write through it would misattribute the write to the primary (or to the ODD's owner)
 * instead of the worktree it was addressed through. Matching the workspace `odd` prefix
 * first keeps the write logically inside that worktree; every other path keeps the
 * existing realpath behaviour.
 */
function logicalOddAbsolute(absolute: string, root: LogicalRoot): string | null {
  for (const base of [root.raw, root.canonical]) {
    if (absolute === base) return root.canonical;
    if (!absolute.startsWith(`${base}${sep}`)) continue;
    const rel = absolute.slice(base.length + 1);
    if (rel === "odd" || rel.startsWith(`odd${sep}`)) {
      return join(root.canonical, ...rel.split(sep));
    }
    return null;
  }
  return null;
}

/** Repository-style relative path of `target` under `root`, or null when it is not inside. */
function relativeInside(root: string, target: string): string | null {
  const rel = relative(root, target);
  if (rel === "") return "";
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

function isManagedRoot(workspace: WorkspaceRecord): boolean {
  return workspace.kind === "root" && workspace.creationState === "created";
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
  const lexical = resolve(cwd, rawPath);
  const primaryRaw = resolve(state.repository?.primaryPath ?? cwd);
  const primary = canonicalizeAbsolute(primaryRaw);
  const workspaces = (state.registry?.workspaces.list(
    state.repository === null ? {} : { repositoryId: state.repository.id },
  ) ?? []) as WorkspaceRecord[];
  // A shared `odd/tasks` symlink must not pull the write into the primary checkout:
  // match the logical workspace/primary `odd` prefix before any realpath resolution.
  const logicalRoots: LogicalRoot[] = [
    { raw: primaryRaw, canonical: primary },
    ...workspaces.map((workspace) => ({
      raw: resolve(workspace.path),
      canonical: canonicalizeAbsolute(workspace.path),
    })),
  ];
  let logical: string | null = null;
  for (const root of logicalRoots) {
    const candidate = logicalOddAbsolute(lexical, root);
    if (candidate !== null && (logical === null || candidate.length > logical.length)) {
      logical = candidate;
    }
  }
  const absolute = logical ?? canonicalizeAbsolute(lexical);

  let containing: WorkspaceRecord | null = null;
  let containingRoot = "";
  let containingRel: string | null = null;
  for (const workspace of workspaces) {
    if (!isManagedRoot(workspace)) continue;
    const root = canonicalizeAbsolute(workspace.path);
    // The delegation/integration parent record (`primary:<repoId>`) points at the primary
    // checkout itself; a write there is the primary guard's business, never a managed target.
    if (root === primary) continue;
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

/** The target workspace's lease when another session's lease still blocks it. */
function leaseBlockReason(
  state: RuntimeState,
  workspace: WorkspaceRecord,
  subject: string,
): string | null {
  const registry = state.registry;
  if (registry === null) return null;
  const lease = getLease(workspace.id, { dbPath: registry.dbPath });
  if (lease === null) return null;
  // A session-id-only match never exempts: another live process can carry the same saved
  // session id. Only the exact generation this process holds in `state.leases` proves it.
  if (
    lease.ownerSessionId === state.sessionId &&
    state.leases.get(workspace.id) === lease.generation
  ) {
    return null;
  }
  const blocker = leaseBlocker(
    lifecycleEnv({ registry, config: state.config, lockDir: state.stateDir }),
    workspace.id,
  );
  if (blocker === null) return null;
  const owner = `session ${lease.ownerSessionId}, pid ${lease.ownerPid}`;
  const why =
    blocker.code === "active-lease"
      ? `${subject} is being worked in another session (${owner}; ${blocker.detail}), so this write is blocked. Wait for that session to finish. `
      : `${subject} belongs to ${owner}, whose process cannot be verified (${blocker.detail}), so this write is blocked. Retry once that session is gone or its lease is cleared. `;
  return `pi-workspaces: ${why}Nothing was written; read-only tools keep working.`;
}

function unavailableReason(workspace: WorkspaceRecord, subject: string): string | null {
  const reasons = livenessReasons(workspace, () => directoryExistsSync(workspace.path));
  if (reasons.length === 0 && !workspace.closed) return null;
  const detail = reasons.length === 0 ? "it is closed" : `it is not live (${reasons.join("; ")})`;
  return (
    `pi-workspaces: ${subject} belongs to workspace ${workspace.displayName} (${workspace.path}), ` +
    `which ${detail} and could not be restored automatically, so this write is blocked. ` +
    `Nothing was written; read-only tools keep working.`
  );
}

/**
 * Pre-assess one addressed workspace of a multi-workspace bash write WITHOUT consuming it:
 * check the writer lease and the liveness/closed state only — no restore, no lease, no binding
 * flip, no registration. A live workspace passes as-is; a non-live one passes only when its
 * lifecycle is one the restore flow accepts (`archived`/`missing`, or `active` with its
 * directory gone or closed), so a workspace that cannot be restored blocks here too.
 */
function bashAddressedBlockReason(
  state: RuntimeState,
  workspace: WorkspaceRecord,
  subject: string,
): string | null {
  const registry = state.registry;
  if (registry === null) return null;
  const fresh = (registry.workspaces.get(workspace.id) ?? workspace) as WorkspaceRecord;
  const holder = leaseBlockReason(state, fresh, subject);
  if (holder !== null) return holder;
  const reasons = livenessReasons(fresh, () => directoryExistsSync(fresh.path));
  if (reasons.length === 0 && !fresh.closed) return null;
  if (
    fresh.lifecycle === "archived" ||
    fresh.lifecycle === "missing" ||
    fresh.lifecycle === "active"
  ) {
    return null;
  }
  return (
    unavailableReason(fresh, subject) ??
    `pi-workspaces: ${subject} belongs to workspace ${fresh.displayName} (${fresh.path}), which could not be restored automatically, so this write is blocked. Nothing was written; read-only tools keep working.`
  );
}

/**
 * Restore `workspace` on demand when it is archived, missing, closed or its directory is gone,
 * and return the live record; null when it cannot be restored. A workspace that is already live
 * is returned as recorded, without touching the restore locks. When the restored workspace is
 * the one this session was recorded against, the session binding becomes managed again.
 */
async function restoreIfNeeded(
  state: RuntimeState,
  workspace: WorkspaceRecord,
  options: { flipBinding?: boolean; ownLease?: OwnLeaseProof } = {},
): Promise<WorkspaceRecord | null> {
  const registry = state.registry;
  if (registry === null || state.repository === null) return null;
  const fresh = registry.workspaces.get(workspace.id) ?? workspace;
  const reasons = livenessReasons(fresh, () => directoryExistsSync(fresh.path));
  if (reasons.length === 0 && !fresh.closed) return fresh;
  try {
    const result = await restoreArchivedWorkspace({
      workspaceId: fresh.id,
      repoPath: state.repository.primaryPath,
      registry,
      config: state.config,
      lockDir: state.stateDir,
      // Only a caller that actually holds the gate lease for this workspace passes a
      // proof of its exact generation (the bash gate path); every other restore passes
      // none, so any live lease — including a same-session-id lease from another
      // process — refuses here, before anything is materialized or flipped.
      ...(options.ownLease === undefined ? {} : { ownLease: options.ownLease }),
    });
    if (!result.restored) return null;
    const restored = registry.workspaces.get(result.workspace.id) ?? result.workspace;
    if (
      (options.flipBinding ?? true) &&
      state.binding.kind === "missing" &&
      state.binding.workspace?.id === restored.id
    ) {
      state.binding = { kind: "managed", workspace: restored };
    }
    return restored;
  } catch {
    // A failed on-demand restore blocks below with the recorded cause; the handler never throws.
    return null;
  }
}

/** The block reason for a workspace that could not be restored on demand. */
function unrestorableReason(
  state: RuntimeState,
  workspace: WorkspaceRecord,
  subject: string,
): string {
  const fresh = (state.registry?.workspaces.get(workspace.id) ?? workspace) as WorkspaceRecord;
  return (
    unavailableReason(fresh, subject) ??
    `pi-workspaces: ${subject} belongs to workspace ${fresh.displayName} (${fresh.path}), which could not be restored automatically, so this write is blocked. Nothing was written; read-only tools keep working.`
  );
}

/**
 * Verify the target workspace is live (restoring it on demand when it is not) and this session
 * holds its writer lease.
 */
async function writableBlockReason(
  state: RuntimeState,
  workspace: WorkspaceRecord,
  subject: string,
): Promise<string | null> {
  const live = await restoreIfNeeded(state, workspace);
  if (live === null) return unrestorableReason(state, workspace, subject);
  workspace = live;
  const holder = leaseBlockReason(state, workspace, subject);
  if (holder !== null) return holder;
  const acquired = acquireExtraLease(state, workspace.id);
  if (!acquired.ok) {
    return (
      `pi-workspaces: ${subject} could not be leased for this session (${acquired.reason}), ` +
      `so this write is blocked. Nothing was written; read-only tools keep working.`
    );
  }
  return null;
}

/**
 * Register a target root with Gentle Shell once per root per session, when the target is
 * outside the session cwd root. Failures are swallowed and returned for the caller to notice.
 */
export function registerWorktreeTarget(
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

/** The note for a newly created ODD worktree: where the file went and which branch holds it. */
function createdNote(targetPath: string, workspace: WorkspaceRecord): string {
  const branch = workspace.branch ?? workspace.displayName;
  return (
    `pi-workspaces: ODD worktree created at ${workspace.path} (branch ${branch}). ` +
    `This write went to ${targetPath}; work on the ODD in that worktree.`
  );
}

/** The note for a write redirected to an existing ODD worktree; never used when nothing moved. */
function redirectedNote(targetPath: string, workspace: WorkspaceRecord): string {
  const branch = workspace.branch ?? workspace.displayName;
  return (
    `pi-workspaces: this write was redirected to the ODD worktree ${workspace.path} ` +
    `(branch ${branch}) at ${targetPath}. Work on the ODD in that worktree.`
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
  oddPath: string | null,
  registrationErrors: string[],
  note?: string,
): OddWriteRouteHandled {
  const { state } = input;
  // Only a redirected write carries a tool note. A created worktree is announced as its own
  // transcript block, and entering/associating with a workspace whose path was already the target
  // does not redirect anything, so it adds no noisy note.
  if (kind === "resume" && note !== undefined) {
    state.toolNotes ??= new Map<string, string>();
    state.toolNotes.set(input.toolCallId, note);
  }
  recordSessionWorkspace(
    input,
    workspace,
    oddPath,
    kind === "created" ? "created" : "confirmed_edit",
  );
  return {
    handled: true,
    kind,
    workspaceId: workspace.id,
    ...(note === undefined ? {} : { note }),
    registrationErrors,
  };
}

/** The workspace's own canonical path for an ODD written through one of its aliases. */
function canonicalWorkspaceOddPath(workspace: WorkspaceRecord, oddPath: string): string {
  if (
    workspace.primaryOdd !== null &&
    (workspace.primaryOdd.path === oddPath || workspace.primaryOdd.aliases.includes(oddPath))
  ) {
    return workspace.primaryOdd.path;
  }
  const associated = workspace.associatedOdds.find(
    (odd) => odd.path === oddPath || odd.aliases.includes(oddPath),
  );
  return associated?.path ?? oddPath;
}

/**
 * Record that this session worked on `oddPath` in `workspace`, and fold the ODD into the
 * workspace metadata through `bindOdd`: a second ODD unions into `associatedOdds` and becomes
 * `activeOdd` while `primaryOdd` stays intact, and a repeat write changes neither twice.
 * Best-effort like the session-workspace association: a registry failure never fails the write.
 */
function recordSessionOdd(
  input: RouteOddWriteInput,
  workspace: WorkspaceRecord,
  oddPath: string,
  eventKind: "created" | "confirmed_edit",
): void {
  const { state } = input;
  const registry = state.registry;
  if (registry === null) return;
  try {
    const fresh = registry.workspaces.get(workspace.id) ?? workspace;
    const canonical = canonicalWorkspaceOddPath(fresh, oddPath);
    registry.sessionOdds.record({
      sessionId: state.sessionId,
      workspaceId: workspace.id,
      oddPath: canonical,
    });
    bindOdd({
      workspaceId: workspace.id,
      oddPath: canonical,
      event: { kind: eventKind },
      registry,
    });
  } catch {
    // Recording who worked on which ODD must not fail a write that already landed its redirect.
  }
}

/** Attach the worktree to this session; the previous association history is kept. */
function recordSessionWorkspace(
  input: RouteOddWriteInput,
  workspace: WorkspaceRecord,
  oddPath?: string | null,
  eventKind: "created" | "confirmed_edit" = "confirmed_edit",
): void {
  const { state } = input;
  const registry = state.registry;
  if (registry === null) return;
  try {
    // The association needs a session row; a session this process has not recorded yet gets the
    // row with its real file and name, so the panel can list the conversation under the worktree
    // it just wrote in.
    const existing = registry.sessions.get(state.sessionId);
    if (existing === null) {
      registry.sessions.upsert({
        id: state.sessionId,
        repositoryId: workspace.repositoryId,
        file: input.sessionFile ?? null,
        name: input.sessionName ?? null,
        meaningful: false,
      });
    } else if (existing.file === null && (input.sessionFile ?? null) !== null) {
      registry.sessions.upsert({
        id: existing.id,
        repositoryId: existing.repositoryId,
        file: input.sessionFile ?? null,
        name: input.sessionName ?? null,
        lastActivityAt: existing.lastActivityAt,
      });
    }
    registry.associations.append({
      sessionId: state.sessionId,
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    if (oddPath !== null && oddPath !== undefined) {
      recordSessionOdd(input, workspace, oddPath, eventKind);
    }
  } catch {
    // A registry that cannot record the association must not fail the write that was redirected.
  }
}

function blocked(reason: string): OddWriteRouteBlocked {
  return { handled: true, block: true, reason, registrationErrors: [] };
}

/** Redirect a handled write into `workspace` at `oddPath`: register first, then rewrite in place. */
async function redirectTo(
  input: RouteOddWriteInput,
  toolInput: Record<string, unknown>,
  workspace: WorkspaceRecord,
  oddPath: string,
  kind: PendingMoveKind,
): Promise<OddWriteRouteResult> {
  const subject = oddPath;
  const writable = await writableBlockReason(input.state, workspace, subject);
  if (writable !== null) return blocked(writable);
  const registrationErrors = registerWorktreeTarget(input.state, input.host, input.cwd, workspace);
  const targetPath = join(canonicalizeAbsolute(workspace.path), ...oddPath.split("/"));
  toolInput.path = targetPath;
  return finishHandled(
    input,
    workspace,
    kind,
    oddPath,
    registrationErrors,
    kind === "created" ? createdNote(targetPath, workspace) : redirectedNote(targetPath, workspace),
  );
}

/**
 * Route one `write`/`edit` tool call (plus a `bash` write addressed into the recorded
 * missing workspace). Returns `undefined` when the call is not this route's business (the
 * extension then runs the write guard as before); a handled result makes the extension
 * skip the guard for that call.
 */
export async function routeOddWrite(input: RouteOddWriteInput): Promise<OddWriteRouteResult> {
  const { state, toolName, toolInput } = input;
  const binding = state.binding;
  if (state.config.enabled === false) return undefined;
  if (state.registry === null || state.repository === null) return undefined;
  if (toolName !== "write" && toolName !== "edit") {
    // A bash write addressed into the recorded missing workspace restores it on demand
    // (via the existing write-target analyzer) before the command runs; every other
    // bash call stays the guard's business.
    if (toolName === "bash" && binding.kind === "missing") {
      if (typeof toolInput !== "object" || toolInput === null) return undefined;
      return routeBashFromMissing(input, toolInput as Record<string, unknown>);
    }
    return undefined;
  }
  if (typeof toolInput !== "object" || toolInput === null) return undefined;
  const record = toolInput as Record<string, unknown>;
  if (typeof record.path !== "string") return undefined;

  const located = locatePath(state, input.cwd, record.path);

  if (binding.kind === "primary") {
    return routeFromPrimary(input, record, located);
  }
  if (binding.kind === "managed") {
    return routeFromHome(input, record, located);
  }
  if (binding.kind === "missing") {
    return routeFromMissing(input, record, located);
  }
  return undefined;
}

/**
 * A `bash` write whose analyzed targets land inside managed workspaces (above all the
 * recorded missing/archived/closed one) restores every addressed workspace on demand —
 * lease, registration and the binding flip to `managed` included — and then lets the
 * command run untouched. A bash write elsewhere is not this route's business.
 */
async function routeBashFromMissing(
  input: RouteOddWriteInput,
  toolInput: Record<string, unknown>,
): Promise<OddWriteRouteResult> {
  const { state } = input;
  const command = toolInput.command;
  if (typeof command !== "string" || command.trim() === "") return undefined;
  const targets = bashWriteTargets(command, input.cwd);
  if (targets.length === 0) return undefined;
  const workspaces = (state.registry?.workspaces.list(
    state.repository === null ? {} : { repositoryId: state.repository.id },
  ) ?? []) as WorkspaceRecord[];
  const managed = workspaces
    .filter(isManagedRoot)
    .map((workspace) => ({ workspace, root: canonicalizeAbsolute(workspace.path) }))
    // The primary checkout's own delegation-parent record is never an addressed workspace.
    .filter(
      (entry) =>
        state.repository === null ||
        entry.root !== canonicalizeAbsolute(state.repository.primaryPath),
    );
  // Every addressed workspace must be restored, not just the longest-rooted one: a command
  // writing into several workspaces would otherwise run with the others still absent.
  // Each target belongs to its longest matching root, as in `locatePath`.
  const addressed: Array<{ workspace: WorkspaceRecord; root: string; target: string }> = [];
  const seen = new Set<string>();
  for (const target of targets) {
    let best: { workspace: WorkspaceRecord; root: string } | null = null;
    for (const candidate of managed) {
      if (relativeInside(candidate.root, target) === null) continue;
      if (best === null || candidate.root.length > best.root.length) best = candidate;
    }
    if (best === null || seen.has(best.workspace.id)) continue;
    seen.add(best.workspace.id);
    addressed.push({ workspace: best.workspace, root: best.root, target });
  }
  if (addressed.length === 0) return undefined;
  // A handled route skips the guard, so a command that also writes into the primary
  // checkout stays with the guard while the primary branch refuses it (principal branch,
  // or unknown — unknown fails closed): restoring here would silently wave the primary
  // write through. When the primary checkout is on a non-principal branch the primary
  // write is allowed by policy, so this route handles the command instead: it restores
  // the addressed managed workspaces and the allowed primary write runs with them.
  if (state.repository !== null) {
    const primaryRoot = canonicalizeAbsolute(state.repository.primaryPath);
    const primaryHit = targets.some(
      (target) =>
        relativeInside(primaryRoot, target) !== null &&
        !addressed.some((entry) => relativeInside(entry.root, target) !== null),
    );
    if (primaryHit) {
      const facts = await primaryBranchFacts(state.repository.primaryPath, state.config);
      if (primaryBranchRefusal(facts.primaryBranch, facts.principalBranch) !== null) {
        return undefined;
      }
    }
  }
  // Pre-assess EVERY addressed workspace before restoring, leasing or flipping the binding:
  // a blocked multi-workspace write must leave registry, leases and binding untouched, or a
  // retry would bypass this route (binding already `managed`) and run into the other
  // session's workspace. Only when every pre-check passes does anything get consumed.
  for (const entry of addressed) {
    const precheck = bashAddressedBlockReason(state, entry.workspace, entry.target);
    if (precheck !== null) return blocked(precheck);
  }
  const recordedId = state.binding.kind === "missing" ? state.binding.workspace?.id : undefined;
  // Acquire this session's writer lease on EVERY addressed workspace before any restore or
  // binding flip. The registry lease is the atomic step: a concurrent writer who takes a
  // lease during the first target's restore is then refused here, before anything is
  // consumed, and the leases this attempt took are released again — so a refused command
  // leaves the binding `missing`, holds no lease from the attempt, and retries identically.
  const acquired: Array<{ workspaceId: string; generation: number }> = [];
  const releaseAcquired = (): void => {
    for (const lease of acquired) {
      releaseExtraLease(state, lease.workspaceId, lease.generation);
    }
  };
  for (const entry of addressed) {
    const priorGeneration = state.leases.get(entry.workspace.id);
    const result = acquireExtraLease(state, entry.workspace.id);
    if (!result.ok) {
      const reason =
        leaseBlockReason(state, entry.workspace, entry.target) ??
        `pi-workspaces: ${entry.target} could not be leased for this session (${result.reason}), so this write is blocked. Nothing was written; read-only tools keep working.`;
      releaseAcquired();
      return blocked(reason);
    }
    if (priorGeneration !== result.lease.generation) acquired.push(result.lease);
  }
  // Every lease passed the gate above, so no other session held an addressed workspace when
  // this attempt was decided. Restore the non-live ones without flipping the binding yet,
  // KEEPING each gate lease held throughout its restore: `restoreIfNeeded` receives proof
  // of the exact gate lease generation held here, so the restore flow treats our live lease as the gate it is
  // (excluding every other writer for the whole restore) rather than a blocker. No
  // release/re-acquire window exists for a concurrent writer to slip into — with two
  // missing targets it cannot take the second target's lease while that restore runs.
  // A failed restore (or a lease that is somehow no longer ours afterwards) releases this
  // attempt's leases again and keeps the binding `missing`, so a retry blocks identically.
  const restored: WorkspaceRecord[] = [];
  for (const entry of addressed) {
    const fresh = (state.registry?.workspaces.get(entry.workspace.id) ??
      entry.workspace) as WorkspaceRecord;
    const reasons = livenessReasons(fresh, () => directoryExistsSync(fresh.path));
    if (reasons.length === 0 && !fresh.closed) {
      restored.push(fresh);
      continue;
    }
    const gateGeneration = state.leases.get(entry.workspace.id);
    const live = await restoreIfNeeded(state, entry.workspace, {
      flipBinding: false,
      ...(gateGeneration === undefined
        ? {}
        : { ownLease: { sessionId: state.sessionId, generation: gateGeneration } }),
    });
    if (live === null) {
      const reason =
        leaseBlockReason(state, entry.workspace, entry.target) ??
        unrestorableReason(state, entry.workspace, entry.target);
      releaseAcquired();
      return blocked(reason);
    }
    // The gate lease was held for the whole restore; verify it is still ours before
    // consuming the attempt (a lost lease must not flip the binding or finish handled).
    const heldGeneration = state.leases.get(entry.workspace.id);
    const registryLease =
      state.registry === null
        ? null
        : getLease(entry.workspace.id, { dbPath: state.registry.dbPath });
    if (
      heldGeneration === undefined ||
      registryLease === null ||
      registryLease.ownerSessionId !== state.sessionId ||
      registryLease.generation !== heldGeneration
    ) {
      const reason =
        leaseBlockReason(state, entry.workspace, entry.target) ??
        `pi-workspaces: ${entry.target} could not be leased for this session, so this write is blocked. Nothing was written; read-only tools keep working.`;
      releaseAcquired();
      return blocked(reason);
    }
    restored.push(live);
  }
  // All addressed workspaces are live and leased here: the recorded missing workspace, when
  // addressed, becomes this session's bound workspace again.
  const recordedRestored = restored.find((workspace) => workspace.id === recordedId);
  if (recordedRestored !== undefined && state.binding.kind === "missing") {
    state.binding = { kind: "managed", workspace: recordedRestored };
  }
  const roots = new Map(addressed.map((entry) => [entry.workspace.id, entry.root]));
  const registrationErrors = restored.flatMap((workspace) =>
    registerWorktreeTarget(state, input.host, input.cwd, workspace),
  );
  // The recorded missing workspace becomes this session's workspace when it was addressed;
  // otherwise the longest addressed root is recorded, as before.
  const selected =
    restored.find((workspace) => workspace.id === recordedId) ??
    restored.reduce((best, workspace) =>
      (roots.get(workspace.id)?.length ?? 0) > (roots.get(best.id)?.length ?? 0) ? workspace : best,
    );
  return finishHandled(input, selected, "enter", null, registrationErrors);
}

/**
 * A session whose recorded workspace is missing recovers on demand instead of blocking: an ODD
 * write creates or reuses its workspace exactly as from the primary checkout (restoring the
 * owner first when it is archived or missing), and a write into a managed root — above all the
 * associated workspace itself — restores that workspace and continues there.
 */
async function routeFromMissing(
  input: RouteOddWriteInput,
  toolInput: Record<string, unknown>,
  located: LocatedPath,
): Promise<OddWriteRouteResult> {
  const { state } = input;
  // A path already addressed inside a managed root — an absolute ODD path inside the recorded
  // missing workspace included — restores that workspace and lands there as addressed; it
  // must never divert into a brand-new workspace for the same ODD.
  if (located.containing !== null) {
    const workspace = located.containing;
    const writable = await writableBlockReason(state, workspace, located.absolute);
    if (writable !== null) return blocked(writable);
    const registrationErrors = registerWorktreeTarget(state, input.host, input.cwd, workspace);
    return finishHandled(input, workspace, "enter", located.oddPath, registrationErrors);
  }
  if (located.oddPath !== null) {
    const owner = findOddOwner(
      state.registry as NonNullable<RuntimeState["registry"]>,
      state.repository?.id ?? "",
      located.oddPath,
    );
    if (owner !== null) {
      return redirectTo(input, toolInput, owner, located.oddPath, "resume");
    }
    return createAndRedirect(input, toolInput, located.oddPath);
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
      return redirectTo(input, toolInput, owner, located.oddPath, "resume");
    }
    return createAndRedirect(input, toolInput, located.oddPath);
  }

  // Rule 3: any file by absolute path inside a managed root workspace of this repository.
  // The path is already the target, so no rewrite or note happens; it still needs a live
  // workspace and a writer lease before the write is allowed through.
  if (located.containing !== null) {
    const workspace = located.containing;
    const subject = located.oddPath ?? located.absolute;
    const writable = await writableBlockReason(state, workspace, subject);
    if (writable !== null) return blocked(writable);
    const registrationErrors = registerWorktreeTarget(state, input.host, input.cwd, workspace);
    return finishHandled(input, workspace, "enter", located.oddPath, registrationErrors);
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

  // A write into another managed root workspace (ODD or not): verify it is live, take an extra
  // writer lease, and register it for this session. The session stays where it is and no note is
  // emitted because the path was not rewritten.
  if (located.containing !== null && located.containing.id !== home.id) {
    const owner = located.containing;
    const subject = located.oddPath ?? located.absolute;
    const writable = await writableBlockReason(state, owner, subject);
    if (writable !== null) return blocked(writable);
    const registrationErrors = registerWorktreeTarget(state, input.host, input.cwd, owner);
    recordSessionWorkspace(input, owner, located.oddPath, "confirmed_edit");
    return {
      handled: true,
      kind: "associate",
      workspaceId: owner.id,
      registrationErrors,
    };
  }

  if (located.oddPath === null) return undefined;

  const owner = findOddOwner(
    state.registry as NonNullable<RuntimeState["registry"]>,
    state.repository?.id ?? "",
    located.oddPath,
  );

  // The home workspace already owns this ODD: the write needs no redirect, but the session
  // still worked on this ODD here, so record the association and the active ODD before letting
  // the write through untouched.
  if (owner !== null && owner.id === home.id) {
    recordSessionWorkspace(input, home, located.oddPath, "confirmed_edit");
    return undefined;
  }
  // An ODD owned elsewhere but not written inside that workspace stays untouched by the route.
  if (owner !== null) return undefined;

  // Rule 4: an ODD created here (the file does not exist yet and no owner exists).
  const insideHome = located.containing !== null && located.containing.id === home.id;
  if (!insideHome && !located.insidePrimary) return undefined;
  if (existsSync(located.absolute)) return undefined;
  return createAndRedirect(input, toolInput, located.oddPath);
}

/** Create (or reuse) the ODD's workspace from the default branch and redirect the write to it. */
/** Text a write/edit tool call is about to write, for ODD title/type inference. */
function contentFromToolInput(toolInput: Record<string, unknown>): string | null {
  if (typeof toolInput.content === "string") return toolInput.content;
  if (typeof toolInput.newText === "string") return toolInput.newText;
  const edits = toolInput.edits;
  if (Array.isArray(edits)) {
    const parts = edits
      .map((edit) =>
        edit !== null &&
        typeof edit === "object" &&
        typeof (edit as Record<string, unknown>).newText === "string"
          ? String((edit as Record<string, unknown>).newText)
          : "",
      )
      .filter((part) => part.length > 0);
    if (parts.length > 0) return parts.join("\n");
  }
  return null;
}

async function createAndRedirect(
  input: RouteOddWriteInput,
  toolInput: Record<string, unknown>,
  oddPath: string,
): Promise<OddWriteRouteResult> {
  const { state } = input;
  let result: Awaited<ReturnType<typeof createOrReuseOddWorkspace>>;
  const oddContent = contentFromToolInput(toolInput);
  try {
    result = await createOrReuseOddWorkspace({
      registry: state.registry as NonNullable<RuntimeState["registry"]>,
      config: state.config,
      lockDir: state.stateDir,
      repoPath: state.repository?.primaryPath ?? input.cwd,
      oddPath,
      ...(oddContent === null ? {} : { oddContent }),
    });
  } catch (error) {
    return blocked(
      `pi-workspaces: could not create the workspace for ${oddPath}: ${errorMessage(error)}. ` +
        `The write was not run; fix the cause and retry.`,
    );
  }
  if (result.needsRestore) {
    const restored = await restoreIfNeeded(state, result.workspace);
    if (restored !== null) {
      return redirectTo(input, toolInput, restored, oddPath, "resume");
    }
    return blocked(
      unavailableReason(result.workspace, oddPath) ??
        `pi-workspaces: ${oddPath} belongs to workspace ${result.workspace.displayName}, which could not be restored automatically, so this write is blocked. Nothing was written; read-only tools keep working.`,
    );
  }
  if (!result.created) {
    return redirectTo(input, toolInput, result.workspace, oddPath, "resume");
  }
  return redirectTo(input, toolInput, result.workspace, oddPath, "created");
}
