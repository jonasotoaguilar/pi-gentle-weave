/**
 * Delegation interception and completion correlation (PRD sections 5 and 8).
 *
 * Only worker launches are managed: a worker launch gets its own prepared child workspace through
 * the adapter and its launch arguments are rewritten in place (Pi honours `event.input` mutation).
 * Every other agent — verify, explore, review and judge agents, and any agent that is not
 * classified — is left exactly as the model wrote it, whatever `workspace_root` or
 * `repository_root` it carries, with no delegation row, workspace or guard applied. The child is
 * born from the worktree its launch names in `workspace_root`, or from the session's worktree when
 * it names none, so the integration target is always the worktree the child was born from; a
 * worker pointing at an existing isolated child reuses it untouched. A managed launch that cannot
 * be isolated is blocked in strict mode.
 *
 * A completed delegation is correlated by native task id and its child workspace is captured and
 * retained: `pending` means the delta was captured and is waiting for the parent's decision, so the
 * parent worktree is never touched here and nothing integrates on its own. The parent reads the
 * outcome in a block appended to the tool result or in the background completion message.
 */

import { execFileSync } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  advertiseIsolation,
  attachLaunchPlan,
  continuationPlan,
  type DelegationToolDescriptor,
  GENTLE_SHELL_CONTINUE_TOOL,
  GENTLE_SHELL_RUN_TOOL,
  interceptToolCall,
  type LaunchArgs,
  MODE_FIELD,
  type NativeDelegationResult,
  nativeDelegationFields,
  nativeDelegationTaskId,
  type PreparedLaunch,
  REPOSITORY_FIELD,
  WORKSPACE_FIELD,
} from "./adapter/index.ts";
import type { PiNotice, PiToolCallResult } from "./api.ts";
import { rewriteLaunchPromptPaths } from "./delegation-prompt.ts";
import { primaryBranchFacts, readHeadBranch, runGit } from "./git/index.ts";
import { primaryBranchRefusal } from "./guard.ts";
import { homeLease } from "./lease-set.ts";
import type { ParentRef, WorkspaceBlocker } from "./lifecycle/index.ts";
import {
  adoptExternalWorktree,
  type ChildCapacity,
  carriesOdd,
  childCapacity,
  childSnapshotRef,
  createSubWorkspace,
  directoryExists,
  directoryExistsSync,
  LifecycleError,
  leaseBlocker,
  lifecycleEnv,
  livenessReasons,
  resolveDelegationParent,
} from "./lifecycle/index.ts";
import type { OddWriteHostPort } from "./odd-route.ts";
import { discardChangeset, retainWorkerResult } from "./reconcile/index.ts";
import {
  acquireParentLock,
  acquireRepoLock,
  type ExecutionStatus,
  getLease,
  type IntegrationRecord,
  isOwnerAlive,
  type LockHandle,
  LockTimeoutError,
  listLeases,
  type Registry,
} from "./registry/index.ts";
import { type AdapterCapabilities, MANAGED_ROLES, resolvePolicy } from "./roles/index.ts";
import type { PendingDelegationLaunch, RuntimeState } from "./runtime.ts";
import type {
  AgentRole,
  DelegationId,
  DelegationRecord,
  IntegrationId,
  IntegrationStatus,
  LeaseRecord,
  RolePolicy,
  WorkspaceId,
  WorkspaceRecord,
} from "./types.ts";

export interface DelegationToolLike {
  name: string;
  parameters?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parameterNames(parameters: unknown): string[] {
  if (!isRecord(parameters)) return [];
  const properties = parameters.properties;
  if (!isRecord(properties)) return [];
  return Object.keys(properties);
}

/** Describe installed tools for adapter discovery; nothing is inferred from tool names. */
export function delegationToolDescriptors(
  tools: readonly DelegationToolLike[],
): DelegationToolDescriptor[] {
  return tools
    .filter((tool) => isDelegationTool(tool.name))
    .map((tool) => ({ name: tool.name, parameters: parameterNames(tool.parameters) }));
}

export function isDelegationTool(toolName: string): boolean {
  return toolName === GENTLE_SHELL_RUN_TOOL || toolName === GENTLE_SHELL_CONTINUE_TOOL;
}

function launchEntries(input: unknown): LaunchArgs[] | null {
  if (Array.isArray(input)) {
    return input.every(isRecord) ? (input as LaunchArgs[]) : null;
  }
  return isRecord(input) ? [input] : null;
}

/**
 * Apply a rewritten launch input to the event's own value in place.
 *
 * Pi copies `event.input` mutations into the executed tool, so the object identity is kept:
 * changed keys are assigned, keys the adapter removed (the internal plan field) are deleted, and
 * a same-message batch array is rewritten element by element.
 */
export function applyLaunchInput(target: unknown, next: LaunchArgs | readonly LaunchArgs[]): void {
  if (Array.isArray(next)) {
    if (!Array.isArray(target)) return;
    target.length = 0;
    target.push(...next);
    return;
  }
  if (!isRecord(target)) return;
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(next, key)) delete target[key];
  }
  for (const [key, value] of Object.entries(next)) target[key] = value;
}

export interface DelegationCallInput {
  state: RuntimeState;
  toolName: string;
  toolInput: unknown;
  /** Identity of the tool call, so its native task id can be attached to the created delegation. */
  toolCallId?: string;
  /** Primary checkout branch facts already read by the caller; read here when absent. */
  primaryBranch?: string | null;
  principalBranch?: string | null;
  /** Report a degraded decision (non-strict mode) without blocking the launch. */
  report?: (notice: PiNotice) => void;
  /** Host port for session worktree registration of created isolated worker worktrees. */
  host?: OddWriteHostPort;
  /** Session cwd used to skip registering a worktree the session already lives in. */
  sessionCwd?: string;
  /**
   * Test seam: awaited once, after every blocking check of the call has passed and before the
   * continuations are claimed under the parent lock. A test uses it to interleave a decision with
   * a continuation deterministically. Production never sets it.
   */
  beforeClaimContinuations?: () => Promise<void>;
}

export const NO_MANAGED_WORKSPACE_REASON =
  "pi-workspaces blocked this delegation launch: no managed workspace is bound to this session, so a write-capable agent would run unisolated. Write an ODD under odd/tasks/ so this session gets its workspace, or switch to a non-default branch and work in a worktree.";

export const NO_WRITER_LEASE_REASON =
  "pi-workspaces blocked this delegation launch: this session does not hold the writer lease of its workspace (another writer may own it). Try again once the other session finishes.";

export const INACTIVE_ADAPTER_REASON =
  "pi-workspaces blocked this delegation launch: the delegation adapter could not be discovered, so strict mode refuses a launch that may write.";

export const REGISTRY_UNAVAILABLE_REASON =
  "pi-workspaces blocked this delegation launch: the workspace registry is unavailable in this session, so a write-capable agent would run unisolated. Restart the session; nothing was created.";

/** Why a launch that names the protected primary checkout creates nothing. */
export function primaryCheckoutRefusal(path: string): string {
  return `pi-workspaces refused this delegation launch: its ${WORKSPACE_FIELD} names the protected primary checkout (${path}), and a child created from it would integrate into that checkout, so nothing was created. Delegate from a worktree.`;
}

/** Why a launch that names a managed workspace which is no longer live creates nothing. */
export function retiredParentRefusal(
  workspace: WorkspaceRecord,
  reasons: readonly string[],
): string {
  return `pi-workspaces refused this delegation launch: its ${WORKSPACE_FIELD} names the managed workspace ${workspace.displayName} (${workspace.path}), which is not a live parent (${reasons.join("; ")}), so nothing was created. Delegate from a live worktree.`;
}

/** Why a launch that delegates into a workspace another writer owns creates nothing. */
export function parentLeaseRefusal(
  workspace: WorkspaceRecord,
  lease: LeaseRecord,
  blocker: WorkspaceBlocker,
): string {
  const owner = `session ${lease.ownerSessionId} (pid ${lease.ownerPid})`;
  const why =
    blocker.code === "active-lease"
      ? `is held by the live ${owner}`
      : `belongs to ${owner}, whose process cannot be verified`;
  return `pi-workspaces refused this delegation launch: its ${WORKSPACE_FIELD} names the managed workspace ${workspace.displayName} (${workspace.path}), whose writer lease ${why}, so nothing was created. Delegate from another worktree, or wait for that session to finish, then retry.`;
}

/** Why a launch whose parent worktree is not a directory anymore creates nothing. */
function deadParentPathRefusal(path: string): string {
  return `pi-workspaces refused this delegation launch: the parent worktree ${path} is not a directory any more, so no child workspace can be created from it and nothing was created. Restore the parent worktree, or delegate from a live worktree.`;
}

/** Why a continuation cannot resume the child worktree recorded for its task id. */
function deadContinuedChildRefusal(path: string, reasons: readonly string[]): string {
  return `pi-workspaces refused this continuation: the retained child worktree it would resume (${path}) is not live (${reasons.join("; ")}), so nothing was changed: the delegation keeps its recorded status and the retained result stays where it is. Integrate or discard it with candidate_changes, or delegate a fresh worker.`;
}

/** Why a retained result can no longer be resumed: its child worktree is not registered at all. */
function unregisteredContinuedChildRefusal(delegation: DelegationRecord): string {
  return `pi-workspaces refused this continuation: the retained child worktree of delegation ${delegation.id} is no longer registered (its integration is ${delegation.integrationStatus}), so nothing was changed: the delegation keeps its recorded status and the retained result stays where it is. Decide what is left with candidate_changes (integrate or discard), or delegate a fresh worker.`;
}

/** What one launch entry gets: nothing, a parent to be isolated from, a resumed attempt, or a refusal. */
type EntryDecision =
  | { kind: "untouched" }
  | { kind: "preserved" }
  | { kind: "refused"; reason: string }
  | { kind: "primaryBlocked"; reason: string }
  | { kind: "failClosed" }
  | {
      kind: "resume";
      delegationId: DelegationId;
      parentWorkspaceId: WorkspaceId;
      childWorkspaceId: WorkspaceId;
    }
  | {
      kind: "prepare";
      parent: ParentRef;
      role: AgentRole;
      /** Isolation policy of the role: a `blocked` role never gets a worktree. */
      policy: RolePolicy;
      capabilities: AdapterCapabilities;
    }
  | {
      /** A follow-up worker reusing an existing isolated child worktree untouched. */
      kind: "reuse";
      parentWorkspaceId: WorkspaceId;
      child: WorkspaceRecord;
      role: AgentRole;
      policy: RolePolicy;
    };

interface DecideEntryInput {
  state: RuntimeState;
  toolName: string;
  entry: LaunchArgs;
  /** The worktree a launch without `workspace_root` is born from; resolved once, on demand. */
  sessionParent: () => Promise<SessionParentDecision>;
  /** Primary checkout branch facts, read once per call on demand. */
  primaryFacts: () => Promise<PrimaryBranchFacts>;
}

interface PrimaryBranchFacts {
  primaryBranch: string | null;
  principalBranch: string | null;
}

/** What the session's own worktree gives a launch that names none. */
type SessionParentDecision =
  | { kind: "parent"; parent: ParentRef }
  /** The session's worktree is not there as a directory, so no child can be born from it. */
  | { kind: "refused"; reason: string }
  /** The primary checkout is on its principal branch, or its branch could not be read. */
  | { kind: "primaryBlocked"; reason: string }
  /** No worktree of this session is a delegation parent: the launch fails closed. */
  | { kind: "none" };

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function isBackgroundEntry(entry: LaunchArgs): boolean {
  return nonEmptyString(entry[MODE_FIELD])?.toLowerCase() === "background";
}

/** Short candidate name derived from an explicit label or the assigned task prompt. */
export function delegationTaskLabel(entry: LaunchArgs): string | null {
  const direct = ["label", "task_label", "title"]
    .map((key) => nonEmptyString(entry[key]))
    .find((value) => value !== null);
  if (direct !== undefined && direct !== null) return cleanTaskLabel(direct);
  const prompt = nonEmptyString(entry.task) ?? nonEmptyString(entry.prompt);
  if (prompt === null) return null;
  const first = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (first === undefined) return null;
  const spec =
    /^Spec:\s*(?:odd\/tasks\/)?([^,\s]+?)(?:\.md)?(?:\s*,\s*([A-Za-z0-9-]+))?(?:\s*,.*)?$/i.exec(
      first,
    );
  if (spec !== null) {
    const odd = spec[1] ?? "";
    const task = spec[2] ?? "";
    const label = [task, odd].filter((part) => part.length > 0).join(" · ");
    if (label !== "") return cleanTaskLabel(label);
  }
  return cleanTaskLabel(first);
}

function cleanTaskLabel(value: string): string | null {
  const plain = String(value)
    .replace(/[`*_#]/g, "")
    .replace(/^[-*>\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain === "") return null;
  return plain.length > 48 ? `${plain.slice(0, 47).trimEnd()}…` : plain;
}

/**
 * The worktree a launch without `workspace_root` is born from.
 *
 * A session bound to a managed workspace delegates from it, but only while that workspace is live:
 * a workspace archived, removed or gone from disk after the session was bound is no parent, so the
 * launch fails closed instead of recording a delegation for a worktree that is not there. A session
 * started in an unmanaged worktree of this clone delegates from that worktree, registered implicitly
 * exactly as an explicit `workspace_root` is registered. A session in the protected primary checkout
 * or outside this clone has no parent, so a managed launch keeps failing closed there.
 */
async function sessionParentOf(
  state: RuntimeState,
  primaryFacts: () => Promise<PrimaryBranchFacts>,
): Promise<SessionParentDecision> {
  const binding = state.binding;
  if (binding.kind === "primary") {
    const facts = await primaryFacts();
    const refusal = primaryBranchRefusal(facts.primaryBranch, facts.principalBranch);
    if (refusal !== null) return { kind: "primaryBlocked", reason: refusal };
    const repository = state.repository;
    if (repository === null) return { kind: "none" };
    return {
      kind: "parent",
      parent: {
        kind: "external",
        path: repository.primaryPath,
        repositoryPath: repository.primaryPath,
      },
    };
  }
  if (binding.kind === "managed") {
    // The binding is a session-start snapshot; the registry is the source of truth. A workspace
    // archived, removed or gone from disk since the session started is no parent, so the launch
    // fails closed instead of recording a delegation for a worktree that is no longer usable.
    const workspace = state.registry?.workspaces.get(binding.workspace.id) ?? binding.workspace;
    const isDirectory = await directoryExists(workspace.path);
    // The record's own path is the one just checked.
    const reasons = livenessReasons(workspace, () => isDirectory);
    return reasons.length === 0
      ? { kind: "parent", parent: { kind: "record", workspace } }
      : { kind: "none" };
  }
  if (binding.kind !== "unmanaged") return { kind: "none" };
  const registry = state.registry;
  const repositoryId = state.repository?.id ?? null;
  if (registry === null || repositoryId === null) return { kind: "none" };
  const resolved = await resolveDelegationParent({
    registry,
    config: state.config,
    lockDir: state.stateDir,
    repositoryId,
    sessionWorkspaceId: null,
    workspaceRoot: binding.path,
  });
  switch (resolved.kind) {
    case "workspace":
      return { kind: "parent", parent: { kind: "record", workspace: resolved.workspace } };
    case "external":
      return {
        kind: "parent",
        parent: {
          kind: "external",
          path: resolved.path,
          repositoryPath: resolved.repositoryPath,
        },
      };
    case "notDirectory":
      // The worktree this session runs in was replaced by a file (or sits below one): the launch
      // is refused with what is true, instead of being reported as another project or failing
      // closed as if the session were unbound.
      return { kind: "refused", reason: deadParentPathRefusal(resolved.path) };
    default:
      return { kind: "none" };
  }
}

async function canonicalPathOrSelf(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

async function sameCanonicalPath(left: string, right: string): Promise<boolean> {
  return (await canonicalPathOrSelf(left)) === (await canonicalPathOrSelf(right));
}

async function readPrimaryBranchFacts(
  state: RuntimeState,
  primaryBranch: string | null | undefined,
  principalBranch: string | null | undefined,
): Promise<PrimaryBranchFacts> {
  if (primaryBranch !== undefined || principalBranch !== undefined) {
    return {
      primaryBranch: primaryBranch ?? null,
      principalBranch: principalBranch ?? null,
    };
  }
  const path =
    state.binding.kind === "primary"
      ? (state.repository?.primaryPath ?? state.binding.primaryPath)
      : (state.repository?.primaryPath ?? null);
  if (path === null) return { primaryBranch: null, principalBranch: null };
  return primaryBranchFacts(path, state.config);
}

/**
 * The registry parent record for a delegation born from the primary checkout on a non-default
 * branch. It is recorded once per repository, provenance `external` so ordinary lifecycle
 * operations never move or remove it, and kept `provisional` so it does not duplicate the
 * primary checkout row the panel derives. Only delegation and integration address it.
 */
async function ensurePrimaryParent(
  state: RuntimeState,
  path: string,
): Promise<{ workspace: WorkspaceRecord; created: boolean }> {
  const registry = state.registry;
  const repository = state.repository;
  if (registry === null || repository === null) {
    throw new LifecycleError("cannot register the primary checkout as a delegation parent");
  }
  const target = await canonicalPathOrSelf(path);
  for (const workspace of registry.workspaces.list({
    repositoryId: repository.id,
    kind: "root",
  })) {
    if (workspace.path === path || (await sameCanonicalPath(workspace.path, target))) {
      return { workspace, created: false };
    }
  }
  const lock = acquireRepoLock(state.stateDir, repository.id);
  try {
    for (const workspace of registry.workspaces.list({
      repositoryId: repository.id,
      kind: "root",
    })) {
      if (workspace.path === path || (await sameCanonicalPath(workspace.path, target))) {
        return { workspace, created: false };
      }
    }
    const id = `primary:${repository.id}`;
    const current = registry.workspaces.get(id);
    if (current !== null) return { workspace: current, created: false };
    const branch = readHeadBranch(target);
    const head = await runGit(target, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
    const baseRevision = head.code === 0 && head.stdout.trim() !== "" ? head.stdout.trim() : null;
    const journalId = registry.journal.start(`repo:${repository.id}`, "workspace_primary_parent", {
      path: target,
    });
    try {
      registry.workspaces.createIntent({
        id,
        repositoryId: repository.id,
        kind: "root",
        provenance: "external",
        displayName: "primary checkout",
        namingSource: "manual",
        path: target,
        branch,
        baseRevision,
        lifecycle: "provisional",
      });
      const created = registry.workspaces.markCreated(id, {
        gitAdminDir: null,
        branch,
        baseRevision,
        lifecycle: "provisional",
      });
      registry.journal.complete(journalId, { workspaceId: created.id, path: created.path });
      return { workspace: created, created: true };
    } catch (error) {
      registry.journal.fail(journalId, {
        path: target,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  } finally {
    lock.release();
  }
}

/**
 * Refuse a parent workspace whose writer lease another session owns.
 *
 * A lease of this session is the one that made the launch possible, so it is fine. Ownership is
 * compared here and liveness is asked from `leaseBlocker`, the single owner of those rules: a
 * lease whose owner is confirmed dead blocks nobody.
 */
function parentLeaseRefusalOf(state: RuntimeState, parent: WorkspaceRecord): string | null {
  const registry = state.registry;
  if (registry === null) return null;
  const lease = getLease(parent.id, { dbPath: registry.dbPath });
  if (lease === null || lease.ownerSessionId === state.sessionId) return null;
  const blocker = leaseBlocker(
    lifecycleEnv({ registry, config: state.config, lockDir: state.stateDir }),
    parent.id,
  );
  return blocker === null ? null : parentLeaseRefusal(parent, lease, blocker);
}

/**
 * Refuse a launch whose parent worktree cannot be registered, so the batch creates nothing.
 *
 * Registration is the one step of preparation that writes before a child is created, so a failure
 * is reported as a block instead of escaping the interceptor as an exception. A registration made
 * earlier in the same batch is named instead of being denied: the registry cannot unregister a
 * workspace, so only the child and the launch are ever absent.
 */
function adoptionRefusal(path: string, error: unknown, registered: readonly string[]): string {
  const message = error instanceof Error ? error.message : String(error);
  const outcome =
    registered.length === 0
      ? "so nothing was created."
      : `so no launch and no child was created; the worktree ${registered.join(", ")} was registered as an external parent before this refusal and stays registered.`;
  return `pi-workspaces refused this delegation launch: its ${WORKSPACE_FIELD} names the worktree ${path}, which cannot be registered as a parent (${message}), ${outcome}`;
}

/**
 * The registered parent a prepared entry is isolated from.
 *
 * Every external parent of a prepared entry was adopted before any delegation row or child
 * worktree was created, so a miss here is a programming error, not a launch condition.
 */
function registeredParent(
  parent: ParentRef,
  adopted: Map<string, WorkspaceRecord>,
): WorkspaceRecord {
  if (parent.kind === "record") return parent.workspace;
  const workspace = adopted.get(parent.path);
  if (workspace === undefined) {
    throw new LifecycleError(`the external parent ${parent.path} was not registered`);
  }
  return workspace;
}

/**
 * Decide whether a continuation runs its delegation again in the child worktree.
 *
 * A continuation carries no agent and no working directory: Gentle Shell resumes the worktree
 * recorded for the task id, so the delegation behind that task id is in flight again even though no
 * launch was intercepted. The decision is returned, never written: the caller records the attempt
 * as running only once the whole call has passed every blocking check, so a blocked call leaves
 * every delegation exactly as it was.
 *
 * Only the retained case resumes something: a delegation whose result was fully integrated is
 * recreated and one without an isolated child has nothing to resume, so both stay untouched. A
 * retained child that is no longer live (archived, removed, or its directory gone) is refused
 * instead of being marked running, so a dead worktree is never resumed silently. The same holds
 * for a retained result whose child row is gone: `continuationPlan` can no longer name it, so the
 * missing registration is refused here, before the plan is trusted.
 *
 * The execution status is deliberately not a reason to refuse here: a delegation already `running`
 * is the case this call recovers, because an abandoned continued attempt never reports a result on
 * its own. `continuationRefusalUnderLock` re-reads it and accepts the same status, refusing only
 * `queued`.
 */
async function resumeContinuedDelegation(
  state: RuntimeState,
  entry: LaunchArgs,
): Promise<EntryDecision> {
  const registry = state.registry;
  const taskId = nonEmptyString(entry.task_id);
  if (registry === null || taskId === null) return { kind: "untouched" };
  const delegation = registry.delegations.getByTaskId(taskId);
  if (delegation === null) return { kind: "untouched" };
  // Only a managed worker continuation is resumed: a legacy verify row is left untouched like
  // any other non-managed role.
  if (!MANAGED_ROLES.includes(delegation.role)) return { kind: "untouched" };
  const plan = continuationPlan({ registry, delegationId: delegation.id });
  if (plan.action !== "resume" || plan.workspaceId === null) {
    // A result still waiting for a decision whose child row is gone is not "nothing to resume":
    // the retained child Gentle Shell would resume is no longer registered.
    return UNDECIDED_INTEGRATIONS.includes(delegation.integrationStatus)
      ? { kind: "refused", reason: unregisteredContinuedChildRefusal(delegation) }
      : { kind: "untouched" };
  }

  // Liveness is decided on the record read now, never on the state the plan was derived from.
  const child = registry.workspaces.get(plan.workspaceId);
  if (child === null) {
    return {
      kind: "refused",
      reason: deadContinuedChildRefusal(plan.workspaceId, ["no workspace record was found for it"]),
    };
  }
  const isDirectory = await directoryExists(child.path);
  const reasons = livenessReasons(child, () => isDirectory);
  if (reasons.length > 0) {
    return { kind: "refused", reason: deadContinuedChildRefusal(child.path, reasons) };
  }
  return {
    kind: "resume",
    delegationId: delegation.id,
    parentWorkspaceId: delegation.parentWorkspaceId,
    childWorkspaceId: child.id,
  };
}

/**
 * Decide one launch entry, in the order the launch fields are resolved: another project first,
 * then the agent the plugin manages, then the worktree the launch names, then the session's own
 * worktree. Nothing is created here.
 */
async function decideEntry(input: DecideEntryInput): Promise<EntryDecision> {
  const { state, entry } = input;
  const registry = state.registry;
  if (registry === null) return { kind: "untouched" };
  // Another project is outside this plugin: no delegation, no worktree, no refusal, no notice.
  if (nonEmptyString(entry[REPOSITORY_FIELD]) !== null) return { kind: "untouched" };
  // A continuation resumes the workspace recorded for its task id and never creates one.
  if (input.toolName === GENTLE_SHELL_CONTINUE_TOOL) {
    return await resumeContinuedDelegation(state, entry);
  }
  // A launch that names no agent is not a managed delegation.
  if (entry.agent === undefined) return { kind: "untouched" };

  const role = state.adapter.classify({ agent: entry.agent });
  const capabilities = state.adapter.capabilitiesFor({ agent: entry.agent });
  const policy = resolvePolicy(role, state.config);
  // Only worker is managed: every other agent, verify included, is returned exactly as written
  // before any workspace, lease or branch check.
  if (policy === "untouched") return { kind: "untouched" };
  // A role this configuration refuses never registers a worktree, whatever the launch names.
  if (policy === "blocked") {
    const session = await input.sessionParent();
    if (session.kind === "refused") return { kind: "refused", reason: session.reason };
    if (session.kind === "primaryBlocked") return session;
    if (session.kind === "none") return { kind: "failClosed" };
    return { kind: "prepare", parent: session.parent, role, policy, capabilities };
  }

  const launched = (parent: ParentRef): EntryDecision => ({
    kind: "prepare",
    parent,
    role,
    policy,
    capabilities,
  });

  const workspaceRoot = nonEmptyString(entry[WORKSPACE_FIELD]);
  if (workspaceRoot !== null) {
    const repositoryId =
      state.repository?.id ??
      (state.binding.kind === "managed" ? state.binding.workspace.repositoryId : null);
    if (repositoryId === null) {
      // Without a repository the field cannot be resolved; upstream validates it instead.
      return { kind: "preserved" };
    }
    const resolved = await resolveDelegationParent({
      registry,
      config: state.config,
      lockDir: state.stateDir,
      repositoryId,
      sessionWorkspaceId: state.binding.kind === "managed" ? state.binding.workspace.id : null,
      workspaceRoot,
    });
    switch (resolved.kind) {
      case "workspace": {
        // A worker explicitly pointing at an existing isolated child worktree (for example a
        // follow-up after verification found an error) reuses that exact environment: no new
        // child workspace and no new snapshot.
        if (resolved.workspace.kind !== "root") {
          const parentId = resolved.workspace.parentWorkspaceId;
          const parent = parentId === null ? null : registry.workspaces.get(parentId);
          if (parent === null) {
            return {
              kind: "refused",
              reason: `pi-workspaces refused this delegation launch: the isolated worktree ${resolved.workspace.path} has no registered parent workspace, so nothing was created.`,
            };
          }
          return {
            kind: "reuse",
            parentWorkspaceId: parent.id,
            child: resolved.workspace,
            role,
            policy,
          };
        }
        const refusal = parentLeaseRefusalOf(state, resolved.workspace);
        return refusal === null
          ? {
              kind: "prepare",
              parent: { kind: "record", workspace: resolved.workspace },
              role,
              policy,
              capabilities,
            }
          : { kind: "refused", reason: refusal };
      }
      case "external":
        // Not registered yet: the adoption belongs to the batch actually prepared.
        return launched({
          kind: "external",
          path: resolved.path,
          repositoryPath: resolved.repositoryPath,
        });
      case "retired":
        return {
          kind: "refused",
          reason: retiredParentRefusal(resolved.workspace, resolved.reasons),
        };
      case "notDirectory":
        return { kind: "refused", reason: deadParentPathRefusal(resolved.path) };
      case "primary": {
        if (state.binding.kind !== "primary") {
          return { kind: "refused", reason: primaryCheckoutRefusal(resolved.path) };
        }
        const facts = await input.primaryFacts();
        const refusal = primaryBranchRefusal(facts.primaryBranch, facts.principalBranch);
        if (refusal !== null) return { kind: "primaryBlocked", reason: refusal };
        const primaryRepository = state.repository;
        if (primaryRepository === null) return { kind: "preserved" };
        return launched({
          kind: "external",
          path: resolved.path,
          repositoryPath: primaryRepository.primaryPath,
        });
      }
      case "foreign":
        // Not a worktree of this clone: upstream restricts the field itself and rejects it.
        return { kind: "preserved" };
      case "unbound":
        return { kind: "untouched" };
    }
  }

  // No launch field: the session's own worktree is the parent of the child.
  const session = await input.sessionParent();
  if (session.kind === "refused") return { kind: "refused", reason: session.reason };
  if (session.kind === "primaryBlocked") return session;
  if (session.kind === "none") return { kind: "failClosed" };
  return launched(session.parent);
}

/** How many entries of one batch a parent's remaining child capacity is already reserved for. */
interface ParentSlot {
  name: string;
  path: string;
  workspaceId: string | null;
  allocated: number;
}

/**
 * Refuse the entries of a batch that would exceed the configured child bound, per parent.
 *
 * The bound is read at the decision phase with the rule child creation enforces, extended by the
 * earlier entries of this batch that would be prepared for the same parent: the first entries a
 * parent has room for are prepared, every later one is refused. Nothing is created here, so a
 * strict batch that would exceed the bound leaves no registration, delegation row or child behind.
 * A role this configuration blocks never gets a worktree, so it reserves no slot; an entry that can
 * be prepared and only fails later keeps reserving, which is the conservative choice.
 * Returns the reason of each refused entry, keyed by its index in the batch.
 */
function childCapacityRefusals(
  state: RuntimeState,
  decisions: readonly { entry: LaunchArgs; decision: EntryDecision }[],
): Map<number, string> {
  const refusals = new Map<number, string>();
  const registry = state.registry;
  if (registry === null) return refusals;
  const env = lifecycleEnv({ registry, config: state.config, lockDir: state.stateDir });
  const slots = new Map<string, ParentSlot>();
  decisions.forEach(({ decision }, index) => {
    if (decision.kind !== "prepare") return;
    if (decision.policy === "blocked") return;
    const parent = decision.parent;
    let name: string;
    let path: string;
    let workspaceId: string | null;
    if (parent.kind === "record") {
      name = parent.workspace.displayName;
      path = parent.workspace.path;
      workspaceId = parent.workspace.id;
    } else {
      // An external parent registered by an earlier batch already holds children; one that is not
      // registered yet cannot hold a managed child.
      const registered =
        registry.workspaces.list().find((workspace) => workspace.path === parent.path) ?? null;
      name = registered?.displayName ?? parent.path;
      path = parent.path;
      workspaceId = registered?.id ?? null;
    }
    // A distinct external path is a distinct parent, even before it is registered.
    const key = workspaceId === null ? `path:${path}` : `record:${workspaceId}`;
    let slot = slots.get(key);
    if (slot === undefined) {
      slot = { name, path, workspaceId, allocated: 0 };
      slots.set(key, slot);
    }
    const capacity = childCapacity(env, slot.workspaceId, slot.allocated);
    if (capacity.exceeded) {
      refusals.set(index, childCapacityRefusal(slot.name, slot.path, capacity));
      return;
    }
    slot.allocated += 1;
  });
  return refusals;
}

/** Why a role this configuration blocks never runs its batch in strict mode. */
function blockedRoleRefusal(role: AgentRole): string {
  return `pi-workspaces refused this delegation launch: role ${role} has no isolation policy in this configuration, and strict mode blocks a launch without isolation, so nothing was created.`;
}

/** Continuation entries of one call, as the claim under the parent lock sees them. */
type ResumeDecision = Extract<EntryDecision, { kind: "resume" }>;

/** How long a continuation waits for a parent's reconciliation lock before it gives up. */
const CONTINUATION_LOCK_WAIT_MS = 250;

/**
 * Execution status that still keeps a continuation from starting.
 *
 * A `running` delegation is not one of them: the mark itself is idempotent and every guard that
 * matters reads the same field, so re-marking an attempt that is already running is the only way a
 * continuation abandoned without a terminal result is ever recovered. A `queued` row is refused:
 * the read proves the recorded status, not the history of the task, and a continuation marks a
 * delegation that has already run.
 */
const UNSTARTED_EXECUTIONS: readonly ExecutionStatus[] = ["queued"];

/**
 * Why a continuation is refused while another operation holds the parent workspace's lock.
 *
 * The lock is shared: a reconciliation decision and every workspace lifecycle operation of the
 * same parent take it, so the message names that instead of promising which one it is.
 */
function parentWorkspaceLockedRefusal(path: string | null): string {
  const workspace = path === null ? "the parent workspace" : `the parent workspace (${path})`;
  return `pi-workspaces refused this continuation: ${workspace} is locked by another operation (a candidate_changes decision, or a workspace lifecycle operation such as a creation, archive or removal), so nothing was changed: the delegation keeps its recorded status and the retained result stays where it is. Repeat the continuation once that operation has finished.`;
}

/**
 * Why a continuation is refused over an integration still claimed as `integrating`.
 *
 * A free parent lock does not prove the decision behind the claim stopped: the claim is written
 * under that lock, but a decision may still be working on the state it read, and a decision that
 * was interrupted leaves the same row. The message says what the row records and what may explain
 * it, never which one it is, and it promises only what a retry can: the mark is resolved while the
 * retained data is intact, and the retry refuses when the child moved past the capture.
 */
function interruptedDecisionRefusal(integrationId: IntegrationId | null): string {
  const subject =
    integrationId === null
      ? "an integration of this delegation is marked integrating"
      : `integration ${integrationId} of this delegation is marked integrating`;
  return `pi-workspaces refused this continuation: ${subject}, so a decision over this retained result may still be running or may have been interrupted. Nothing was changed. Repeat the continuation once no decision is running. If the mark persists, running candidate_changes on that integration resolves the mark only when the retained data is still intact; it refuses (child-changed) when the child worktree holds edits that were not captured.`;
}

/**
 * Why a continuation is refused for something its locked re-read found.
 *
 * The message states only what that read proves and names no moment of change: some of these facts
 * were already true before the continuation was called, and the lock cannot tell when they held.
 */
function continuationLockedRefusal(found: string): string {
  return `pi-workspaces refused this continuation: when it was re-read under the parent workspace's lock, ${found}, so nothing was changed: the delegation keeps its recorded status and no retained result is resumed. Delegate a fresh worker, or repeat the continuation once the parent's decisions over this result have settled.`;
}

/** Why a continuation is refused because the retained result of its delegation is already decided. */
function continuationDecidedRefusal(status: IntegrationStatus): string {
  return continuationLockedRefusal(`its retained result was already ${status}`);
}

/** The integration of this delegation that is still marked `integrating`, if any. */
function inFlightIntegrationOf(
  registry: Registry,
  delegationId: DelegationId,
  childWorkspaceId: WorkspaceId,
): IntegrationRecord | null {
  return (
    registry.integrations
      .listForWorkspace(childWorkspaceId)
      .find(
        (integration) =>
          integration.delegationId === delegationId && integration.status === "integrating",
      ) ?? null
  );
}

/** What the blocking probe of one retained changeset pin proved. */
type PinState = { kind: "present" } | { kind: "absent" } | { kind: "unknown"; reason: string };

/**
 * Whether the retained result of one integration is still pinned, read synchronously.
 *
 * Retention pins the result trees on `refs/pi-workspaces/changesets/<integrationId>` and a decision
 * drops that pin with the retained data, so its absence means there is no retained result left to
 * resume. The probe keeps fixed arguments (with the repository-config hook/helper execution
 * neutralized), no shell, a 5 s bound and the child worktree as its working directory,
 * and it runs with a blocking spawn because the continuation's critical section is synchronous by
 * design (a few milliseconds instead of widening the lock across an await).
 *
 * `rev-parse --verify --quiet` exits 1 for a ref it cannot resolve, and that exit alone proves the
 * pin is absent. A Git that could not be spawned, or that failed for another reason, proves nothing
 * about the pin: it is reported as unverified with its own reason so the caller fails closed
 * instead of claiming the retained changeset is gone.
 */
function changesetPinState(childPath: string, integrationId: IntegrationId): PinState {
  try {
    execFileSync(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/nonexistent-pi-workspaces-hooks",
        "-c",
        "core.pager=cat",
        "-c",
        "core.editor=true",
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/pi-workspaces/changesets/${integrationId}`,
      ],
      { cwd: childPath, stdio: "ignore", timeout: 5_000 },
    );
    return { kind: "present" };
  } catch (error) {
    const failure = error as {
      status?: number | null;
      code?: string | number;
      signal?: string | null;
    };
    if (failure.status === 1) return { kind: "absent" };
    if (typeof failure.status === "number") {
      return { kind: "unknown", reason: `git exited with status ${failure.status}` };
    }
    if (typeof failure.code === "string") {
      return { kind: "unknown", reason: `git could not be spawned (${failure.code})` };
    }
    if (typeof failure.signal === "string") {
      return { kind: "unknown", reason: `git was terminated by ${failure.signal}` };
    }
    return { kind: "unknown", reason: "git failed without an exit status" };
  }
}

/**
 * Re-check, under the parent lock, everything the continuation decided on state it read before it.
 *
 * Returns the refusal that leaves every row, worktree and ref untouched, or null when the resumed
 * attempt may be marked `running`. A delegation already `running` is accepted: marking it again is
 * idempotent and every guard reads the same field. Every read is synchronous, so no other operation
 * of this process can run between the check and the write.
 */
function continuationRefusalUnderLock(state: RuntimeState, resume: ResumeDecision): string | null {
  const registry = state.registry;
  if (registry === null) return null;
  const delegation = registry.delegations.get(resume.delegationId);
  if (delegation === null) {
    return continuationLockedRefusal("its delegation row was no longer there");
  }
  if (UNSTARTED_EXECUTIONS.includes(delegation.executionStatus)) {
    return continuationLockedRefusal(
      `its delegation is recorded as ${delegation.executionStatus}, and a continuation resumes a delegation that has already run`,
    );
  }
  if (delegation.childWorkspaceId !== resume.childWorkspaceId) {
    return continuationLockedRefusal("its delegation named another child worktree");
  }
  if (delegation.integrationStatus === "integrating") {
    const claim = inFlightIntegrationOf(registry, delegation.id, resume.childWorkspaceId);
    return interruptedDecisionRefusal(claim?.id ?? null);
  }
  if (!UNDECIDED_INTEGRATIONS.includes(delegation.integrationStatus)) {
    return continuationDecidedRefusal(delegation.integrationStatus);
  }
  const child = registry.workspaces.get(resume.childWorkspaceId);
  if (child === null) {
    return continuationLockedRefusal("the child worktree it would resume was no longer registered");
  }
  const reasons = livenessReasons(child, () => directoryExistsSync(child.path));
  if (reasons.length > 0) return deadContinuedChildRefusal(child.path, reasons);
  const integrations = registry.integrations
    .listForWorkspace(child.id)
    .filter((integration) => integration.delegationId === delegation.id);
  const inFlight = integrations.find((integration) => integration.status === "integrating") ?? null;
  if (inFlight !== null) return interruptedDecisionRefusal(inFlight.id);
  const retained =
    integrations
      .filter((integration) => UNDECIDED_INTEGRATIONS.includes(integration.status))
      .at(-1) ?? null;
  if (retained === null) {
    // Nothing undecided is recorded for this delegation: name the status of what it has left, or
    // say that no undecided row was found, instead of claiming a missing pin nothing was asked
    // about or a history the read cannot see.
    const last = integrations.at(-1) ?? null;
    return last === null
      ? continuationLockedRefusal("no retained integration row was found for this delegation")
      : continuationDecidedRefusal(last.status);
  }
  const pin = changesetPinState(child.path, retained.id);
  switch (pin.kind) {
    case "present":
      return null;
    case "absent":
      return continuationLockedRefusal("its retained changeset is no longer there");
    case "unknown":
      return continuationLockedRefusal(
        `its retained changeset could not be verified (${pin.reason})`,
      );
  }
}

/**
 * Mark the continuations of one call running, under the parent's reconciliation lock.
 *
 * `integrateRetained` and `discardRetained` claim their integration as `integrating` while they
 * hold this lock, so the check and the mark below cannot interleave with a decision: whichever
 * side takes the lock first is seen by the other as `integrating` (the decision) or `running` (the
 * continuation). The lock is acquired with a bounded wait, so a continuation that arrives during a
 * long decision is refused instead of started on top of it.
 *
 * Everything here is synchronous on purpose — the acquisition, the check and the write — so no other
 * operation of this process can run between them and the parent is never held across an await. The
 * wait is bounded by the lock helper's own timeout, and a lock that stays held is exactly the case
 * this continuation is refused for.
 *
 * Strict mode refuses the whole call: nothing is marked, so a blocked call leaves every delegation
 * exactly as it was. The reasons of the refused continuations are returned for the caller to block
 * or report.
 */
function claimContinuations(state: RuntimeState, resumes: readonly ResumeDecision[]): string[] {
  const registry = state.registry;
  if (registry === null || resumes.length === 0) return [];
  // One lock per distinct parent, in a stable order: two calls that resume the same parents then
  // wait in the same order instead of blocking each other.
  const parents = [...new Set(resumes.map((resume) => resume.parentWorkspaceId))].sort();
  const handles: LockHandle[] = [];
  const locked = new Set<WorkspaceId>();
  try {
    for (const parentId of parents) {
      try {
        handles.push(
          acquireParentLock(state.stateDir, parentId, { timeoutMs: CONTINUATION_LOCK_WAIT_MS }),
        );
        locked.add(parentId);
      } catch (error) {
        if (!(error instanceof LockTimeoutError)) throw error;
      }
    }
    const refusals: string[] = [];
    const ready: ResumeDecision[] = [];
    for (const resume of resumes) {
      if (!locked.has(resume.parentWorkspaceId)) {
        const path = registry.workspaces.get(resume.parentWorkspaceId)?.path ?? null;
        refusals.push(parentWorkspaceLockedRefusal(path));
        continue;
      }
      // The pre-lock checks gave the early refusal; this one is authoritative, because another
      // operation may have decided the result while this call waited for the lock.
      const refusal = continuationRefusalUnderLock(state, resume);
      if (refusal !== null) {
        refusals.push(refusal);
        continue;
      }
      ready.push(resume);
    }
    if (refusals.length > 0 && state.config.strict) return refusals;
    for (const resume of ready) {
      registry.delegations.setExecutionStatus(resume.delegationId, "running");
    }
    return refusals;
  } finally {
    for (const handle of handles) handle.release();
  }
}

/** Why one launch entry of a batch would exceed the configured child concurrency bound. */
function childCapacityRefusal(name: string, path: string, capacity: ChildCapacity): string {
  const subject = name === path ? path : `${name} (${path})`;
  const held = capacity.active === 1 ? "child workspace" : "child workspaces";
  const more = capacity.pending === 0 ? "this launch" : "this batch";
  return `pi-workspaces refused this delegation launch: its parent worktree ${subject} already holds ${capacity.active} active ${held} and ${more} would add more than the configured bound of ${capacity.limit} allows, so no child workspace was prepared for it.`;
}

/** Prepare one ODD-derived sub-workspace as an isolated launch. */
async function prepareSubWorkspace(input: {
  registry: Registry;
  config: RuntimeState["config"];
  lockDir: string;
  parentWorkspaceId: WorkspaceId;
  role: AgentRole;
  policy: RolePolicy;
  delegationId: DelegationId;
}): Promise<PreparedLaunch> {
  const child = await createSubWorkspace({
    registry: input.registry,
    config: input.config,
    lockDir: input.lockDir,
    parentWorkspaceId: input.parentWorkspaceId,
    role: input.role,
    delegationId: input.delegationId,
  });
  if (child === null) {
    return {
      role: input.role,
      policy: input.policy,
      decision: "blocked",
      workspaceId: null,
      workspaceRoot: null,
      reason: "sub-workspace preparation returned no child workspace",
    };
  }
  return {
    role: input.role,
    policy: input.policy,
    decision: "isolated",
    workspaceId: child.id,
    workspaceRoot: child.path,
    reason: null,
  };
}

let trackedDelegationSequence = 0;

/**
 * Delegation id for a follow-up worker reusing a child. The strictly increasing sequence
 * number keeps ids in creation order even when rows share a millisecond, so retention,
 * which reads the newest delegation of a child, and callers reading the newest row
 * always pick this delegation.
 */
function trackedDelegationId(): string {
  trackedDelegationSequence += 1;
  return `~tracked-${Date.now().toString().padStart(13, "0")}-${String(trackedDelegationSequence).padStart(6, "0")}`;
}

/**
 * Whether any entry of one call belongs to a managed role (`worker`).
 *
 * Every non-managed agent — verify, explore, review, judge and unknown — is outside the plugin, and
 * so is a continuation whose task id has no managed delegation row. A mixed batch with a worker
 * still enters interception so the worker is handled normally while its untouched siblings stay
 * exactly as written.
 */
function entriesHaveManagedRole(
  entries: readonly LaunchArgs[],
  state: RuntimeState,
  toolName: string,
): boolean {
  for (const entry of entries) {
    // Another project is outside this plugin and never triggers a pre-decision guard.
    if (nonEmptyString(entry[REPOSITORY_FIELD]) !== null) continue;
    if (toolName === GENTLE_SHELL_CONTINUE_TOOL) {
      // Without a registry the continuation's role cannot be proven untouched; let the
      // pre-decision guards below fail closed in strict mode instead of bypassing them.
      if (state.registry === null) return true;
      const taskId = nonEmptyString(entry.task_id);
      if (taskId === null) continue;
      const delegation = state.registry.delegations.getByTaskId(taskId) ?? null;
      if (delegation !== null && MANAGED_ROLES.includes(delegation.role)) return true;
      continue;
    }
    if (entry.agent === undefined) continue;
    const role = state.adapter.classify({ agent: entry.agent });
    if (!MANAGED_ROLES.includes(role)) continue;
    if (resolvePolicy(role, state.config) === "untouched") continue;
    return true;
  }
  return false;
}

/**
 * Prepare and intercept one delegation tool call.
 *
 * Returns a block result when the call must not execute; otherwise the event's input has been
 * rewritten in place and the result is null. Every entry is decided before anything is created, so
 * a refused launch leaves no worktree, lease or delegation behind.
 */
export async function interceptDelegation(
  input: DelegationCallInput,
): Promise<PiToolCallResult | null> {
  const { state, toolName } = input;
  if (!state.config.enabled) return null;
  if (!isDelegationTool(toolName)) return null;

  const entries = launchEntries(input.toolInput);
  if (entries === null) return null;
  // A call with no managed worker entry — verify, explore, review, judge, unknown, another
  // project, or a continuation of a task without a managed worker row — is not ours at all: every
  // guard and intercept is bypassed and the input stays exactly as the model wrote it.
  if (!entriesHaveManagedRole(entries, state, toolName)) return null;
  const registry = state.registry;
  const adapter = state.adapter;

  if (registry === null) {
    if (!adapter.discovery.present) {
      if (state.config.strict) return { block: true, reason: INACTIVE_ADAPTER_REASON };
      return null;
    }
    if (state.config.strict) return { block: true, reason: REGISTRY_UNAVAILABLE_REASON };
    input.report?.({
      kind: "warning",
      message: `pi-workspaces: ${REGISTRY_UNAVAILABLE_REASON}`,
    });
    return null;
  }

  let sessionParent: Promise<SessionParentDecision> | null = null;
  let branchFacts: Promise<PrimaryBranchFacts> | null = null;
  const factsOf = () =>
    (branchFacts ??= readPrimaryBranchFacts(state, input.primaryBranch, input.principalBranch));
  const parentOf = () => (sessionParent ??= sessionParentOf(state, factsOf));

  // Decide every entry first: a refused or failing entry creates nothing at all.
  const decisions: Array<{ entry: LaunchArgs; decision: EntryDecision }> = [];
  for (const entry of entries) {
    decisions.push({
      entry,
      decision: await decideEntry({
        state,
        toolName,
        entry,
        sessionParent: parentOf,
        primaryFacts: factsOf,
      }),
    });
  }

  // Only an entry the plugin actually manages triggers the global guards: a preserved or
  // untouched entry is never blocked by the adapter or lease state of the session. A managed
  // worker continuation stays ours even when its plan is untouched, so an inactive adapter
  // cannot leave it unguarded in strict mode.
  const hasManagedContinuation =
    toolName === GENTLE_SHELL_CONTINUE_TOOL &&
    entries.some((entry) => {
      const taskId = nonEmptyString(entry.task_id);
      if (taskId === null) return false;
      const row = registry.delegations.getByTaskId(taskId);
      return row !== null && MANAGED_ROLES.includes(row.role);
    });
  if (
    !hasManagedContinuation &&
    !decisions.some(
      ({ decision }) => decision.kind !== "untouched" && decision.kind !== "preserved",
    )
  ) {
    return null;
  }
  if (!adapter.discovery.present) {
    if (state.config.strict) return { block: true, reason: INACTIVE_ADAPTER_REASON };
    return null;
  }
  // Only a session bound to a managed workspace must hold its writer lease; an unmanaged session
  // worktree, like an explicit `workspace_root`, delegates without one.
  if (
    state.binding.kind === "managed" &&
    homeLease(state) === null &&
    decisions.some(
      ({ decision }) =>
        decision.kind === "prepare" || decision.kind === "reuse" || decision.kind === "resume",
    )
  ) {
    return { block: true, reason: NO_WRITER_LEASE_REASON };
  }

  const primaryRefusals = decisions
    .map(({ decision }) => (decision.kind === "primaryBlocked" ? decision.reason : null))
    .filter((reason): reason is string => reason !== null);
  if (primaryRefusals.length > 0) {
    return { block: true, reason: [...new Set(primaryRefusals)].join("; ") };
  }
  if (decisions.some(({ decision }) => decision.kind === "failClosed")) {
    return { block: true, reason: NO_MANAGED_WORKSPACE_REASON };
  }

  // A role the configuration blocks never runs its batch: refusing it here, before anything is
  // created, keeps a strict block from leaving the batch's other child worktrees and delegation
  // rows behind a call that never runs. Non-strict mode keeps the adapter's report instead.
  if (state.config.strict) {
    decisions.forEach((decided, index) => {
      if (decided.decision.kind !== "prepare") return;
      if (decided.decision.policy !== "blocked") return;
      decisions[index] = {
        entry: decided.entry,
        decision: { kind: "refused", reason: blockedRoleRefusal(decided.decision.role) },
      };
    });
  }

  // The configured child bound is a decision-phase read: refusing here is what keeps a strict
  // batch that would exceed it from creating a registration, a delegation row or a child for the
  // entries before the refusal, which creation could only discover after the fact.
  for (const [index, reason] of childCapacityRefusals(state, decisions)) {
    const refused = decisions[index];
    if (refused !== undefined) refused.decision = { kind: "refused", reason };
  }

  const refusals: string[] = [];
  const preserved: number[] = [];
  decisions.forEach(({ decision }, index) => {
    if (decision.kind === "preserved") preserved.push(index);
    if (decision.kind === "refused") {
      // Non-strict mode runs the launch as the model wrote it, but the refusal stays visible.
      refusals.push(decision.reason);
      preserved.push(index);
    }
  });
  if (refusals.length > 0 && state.config.strict) {
    return { block: true, reason: refusals.join("; ") };
  }

  // Every blocking check has passed: register each distinct external parent before any delegation
  // row or child worktree exists, so a batch whose registration fails creates nothing at all.
  const externalParents = new Map<string, string>();
  for (const { decision } of decisions) {
    if (decision.kind === "prepare" && decision.parent.kind === "external") {
      // One registration per distinct path, however many entries of the batch name it.
      externalParents.set(decision.parent.path, decision.parent.repositoryPath);
    }
  }
  const adopted = new Map<string, WorkspaceRecord>();
  const createdRootWorkspaceIds: WorkspaceId[] = [];
  const primaryPath = state.repository?.primaryPath ?? null;
  for (const [path, repositoryPath] of externalParents) {
    try {
      const isPrimary = primaryPath !== null && (await sameCanonicalPath(path, primaryPath));
      const registered = isPrimary
        ? await ensurePrimaryParent(state, path)
        : {
            workspace: await adoptExternalWorktree({
              registry,
              config: state.config,
              lockDir: state.stateDir,
              repoPath: repositoryPath,
              path,
            }),
            created: true,
          };
      adopted.set(path, registered.workspace);
      if (registered.created && !createdRootWorkspaceIds.includes(registered.workspace.id)) {
        createdRootWorkspaceIds.push(registered.workspace.id);
      }
    } catch (error) {
      return { block: true, reason: adoptionRefusal(path, error, [...adopted.keys()]) };
    }
  }

  const prepareReasons: string[] = [];
  const preparedEntries: LaunchArgs[] = [];
  const createdDelegationIds: DelegationId[] = [];
  const backgroundPaths: string[] = [];
  for (const { entry, decision } of decisions) {
    let preparedEntry = entry;
    switch (decision.kind) {
      // Everything that is not prepared is written exactly as it was decided: a continuation
      // resumes what Gentle Shell recorded, a preserved launch names its own worktree, an untouched
      // one is not ours and a refused one was already reported (non-strict mode only).
      case "resume": {
        // A continuation resumes the recorded child worktree: redirect prompt mentions of the
        // parent/primary paths into that child, as for a fresh isolated launch.
        const parentPath = registry.workspaces.get(decision.parentWorkspaceId)?.path ?? null;
        const childPath = registry.workspaces.get(decision.childWorkspaceId)?.path ?? null;
        preparedEntries.push(
          childPath === null
            ? entry
            : rewriteLaunchPromptPaths(entry, {
                fromPaths: [parentPath, primaryPath],
                toPath: childPath,
              }),
        );
        continue;
      }
      case "untouched":
      case "preserved":
      case "refused":
      case "primaryBlocked":
      case "failClosed":
        preparedEntries.push(entry);
        continue;
      case "reuse": {
        try {
          const delegation = registry.delegations.create({
            id: trackedDelegationId(),
            role: decision.role,
            parentWorkspaceId: decision.parentWorkspaceId,
            launchingSessionId: state.sessionId,
            taskLabel: delegationTaskLabel(entry),
          });
          createdDelegationIds.push(delegation.id);
          registry.delegations.attachChild(delegation.id, decision.child.id);
          const parentPath = registry.workspaces.get(decision.parentWorkspaceId)?.path ?? null;
          const launchEntry = rewriteLaunchPromptPaths(entry, {
            fromPaths: [parentPath, primaryPath],
            toPath: decision.child.path,
          });
          preparedEntry = attachLaunchPlan(launchEntry, {
            delegationId: delegation.id,
            workspaceId: decision.child.id,
            parentWorkspaceId: decision.parentWorkspaceId,
          });
          if (isBackgroundEntry(entry)) backgroundPaths.push(decision.child.path);
        } catch (error) {
          prepareReasons.push(error instanceof Error ? error.message : String(error));
        }
        preparedEntries.push(preparedEntry);
        continue;
      }
      case "prepare":
        break;
      default: {
        // A decision kind added without a branch here would silently become a launch.
        const unhandled: never = decision;
        throw new Error(`unhandled launch decision: ${JSON.stringify(unhandled)}`);
      }
    }
    const parent = registeredParent(decision.parent, adopted);
    let delegation: DelegationRecord;
    try {
      delegation = registry.delegations.create({
        role: decision.role,
        parentWorkspaceId: parent.id,
        launchingSessionId: state.sessionId,
        taskLabel: delegationTaskLabel(entry),
      });
    } catch (error) {
      prepareReasons.push(error instanceof Error ? error.message : String(error));
      preparedEntries.push(preparedEntry);
      continue;
    }
    let prepared: PreparedLaunch;
    try {
      // A parent that carries an ODD (its own, or one an explicit
      // `workspace_root` resolved to — the explicit root is the parent here,
      // so it still wins over the session's workspace) delegates into a
      // sub-workspace derived from that ODD. Only when the adapter advertises
      // safe isolation: otherwise the adapter's own preparation refuses or
      // downgrades exactly as it does for every other launch. A parent with
      // no bound ODD keeps today's ordinary child through the adapter.
      const deriveSubWorkspace =
        decision.role === "worker" &&
        carriesOdd(parent) &&
        decision.policy !== "blocked" &&
        advertiseIsolation(adapter.discovery.capabilities);
      prepared = deriveSubWorkspace
        ? await prepareSubWorkspace({
            registry,
            config: state.config,
            lockDir: state.stateDir,
            parentWorkspaceId: parent.id,
            role: decision.role,
            policy: decision.policy,
            delegationId: delegation.id,
          })
        : await adapter.prepare({
            registry,
            config: state.config,
            lockDir: state.stateDir,
            parentWorkspaceId: parent.id,
            role: decision.role,
            delegationId: delegation.id,
            capabilities: decision.capabilities,
          });
    } catch (error) {
      await rollbackDelegation(state, delegation.id).catch(() => false);
      prepareReasons.push(error instanceof Error ? error.message : String(error));
      preparedEntries.push(preparedEntry);
      continue;
    }
    if (prepared.decision === "blocked") {
      await rollbackDelegation(state, delegation.id).catch(() => false);
      prepareReasons.push(
        prepared.reason ?? `no isolated workspace was prepared for role ${decision.role}`,
      );
      preparedEntries.push(preparedEntry);
      continue;
    }
    createdDelegationIds.push(delegation.id);
    const isolatedPath =
      prepared.decision === "isolated"
        ? (prepared.workspaceRoot ??
          (prepared.workspaceId === null
            ? null
            : (registry.workspaces.get(prepared.workspaceId)?.path ?? null)))
        : null;
    // Redirect prompt mentions of the parent worktree/primary checkout into the isolated child,
    // so the worker's absolute paths agree with the injected workspace_root.
    const launchEntry =
      isolatedPath === null
        ? entry
        : rewriteLaunchPromptPaths(entry, {
            fromPaths: [parent.path, primaryPath],
            toPath: isolatedPath,
          });
    if (prepared.workspaceId !== null) {
      preparedEntry = attachLaunchPlan(launchEntry, {
        delegationId: delegation.id,
        workspaceId: prepared.workspaceId,
        parentWorkspaceId: parent.id,
        ...(parent.kind === "root" ? {} : { nested: true }),
      });
      if (isBackgroundEntry(entry)) {
        const childPath =
          prepared.workspaceRoot ?? registry.workspaces.get(prepared.workspaceId)?.path ?? null;
        if (childPath !== null) backgroundPaths.push(childPath);
      }
    } else {
      preparedEntry = launchEntry;
    }
    preparedEntries.push(preparedEntry);
  }

  const rollbackCreated = async (): Promise<void> => {
    const ids = createdDelegationIds.splice(0);
    for (const id of ids) await rollbackDelegation(state, id).catch(() => false);
  };

  const preparedInput: LaunchArgs | LaunchArgs[] = Array.isArray(input.toolInput)
    ? preparedEntries
    : (preparedEntries[0] ?? {});
  const result = interceptToolCall({
    toolName,
    input: preparedInput,
    adapter,
    registry,
    config: state.config,
    ...(preserved.length === 0 ? {} : { preserved }),
  });
  const reasons = [result.reason, ...prepareReasons, ...refusals].filter(
    (reason): reason is string => typeof reason === "string" && reason !== "",
  );
  if (result.decision !== "blocked") {
    const beforeClaimContinuations = input.beforeClaimContinuations;
    if (beforeClaimContinuations !== undefined) await beforeClaimContinuations();
    // Every blocking check has passed, so the continuations that resume a retained child worktree
    // run again from here: no call that is blocked above or by the adapter writes an execution
    // status. This happens before the call executes (this returns null), so child removal, the
    // in-flight blockers, cleanup and the reconcile decisions all see the continued attempt.
    const refusedContinuations = claimContinuations(
      state,
      decisions
        .map(({ decision }) => decision)
        .filter((decision): decision is ResumeDecision => decision.kind === "resume"),
    );
    if (refusedContinuations.length > 0 && state.config.strict) {
      await rollbackCreated();
      return { block: true, reason: [...reasons, ...refusedContinuations].join("; ") };
    }
    applyLaunchInput(input.toolInput, result.input);
    // Worker/verify child worktrees are candidates, not session worktrees: they are deliberately
    // NOT appended to Gentle Shell's session-worktree registry, so their unapproved edits never
    // surface in the shell's ordinary changes surface. They are reviewed from the /workspace
    // candidate viewer and decided with candidate_changes (or the panel's I/X).
    if (
      input.toolCallId !== undefined &&
      input.toolCallId !== "" &&
      createdDelegationIds.length > 0
    ) {
      state.pendingLaunches ??= new Map();
      const pending: PendingDelegationLaunch = { delegationIds: createdDelegationIds };
      state.pendingLaunches.set(input.toolCallId, pending);
      if (createdRootWorkspaceIds.length > 0) {
        launchCreatedRoots.set(pending, createdRootWorkspaceIds);
        let createdByLaunch = launchCreatedRootRegistrations.get(registry);
        if (createdByLaunch === undefined) {
          createdByLaunch = new Set();
          launchCreatedRootRegistrations.set(registry, createdByLaunch);
        }
        for (const rootId of createdRootWorkspaceIds) createdByLaunch.add(rootId);
      }
    }
    if (input.toolCallId !== undefined && input.toolCallId !== "" && backgroundPaths.length > 0) {
      const note = backgroundPaths
        .map((path) => `pi-workspaces: isolated worktree: ${path}`)
        .join("\n");
      const existing = state.toolNotes.get(input.toolCallId);
      state.toolNotes.set(input.toolCallId, existing === undefined ? note : `${existing}\n${note}`);
    }
    // Non-strict mode lets the launch run but never silently: the degraded decision is reported.
    const notices = [...reasons, ...refusedContinuations];
    if (notices.length > 0) {
      input.report?.({ kind: "warning", message: `pi-workspaces: ${notices.join("; ")}` });
    }
    return null;
  }
  await rollbackCreated();
  return {
    block: true,
    reason: reasons.length === 0 ? INACTIVE_ADAPTER_REASON : reasons.join("; "),
  };
}

/**
 * Attach a native task id to the delegation of an intercepted launch, or to the delegation already
 * recorded for it. `toolCallId` names the launch whose result carried the id, so a tool result
 * resolves only its own delegation. Without it (the background completion message) only a task id
 * already recorded for a known delegation resolves; an unknown task id never claims a pending
 * launch, so an unrelated completion cannot take over a delegation that never saw its own task id.
 */
export function attachNativeTaskId(input: {
  state: RuntimeState;
  taskId: string | null | undefined;
  toolCallId?: string | null;
}): DelegationRecord | null {
  const registry = input.state.registry;
  const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
  if (registry === null || taskId === "") return null;
  const existing = registry.delegations.getByTaskId(taskId);
  const map = input.state.pendingLaunches;
  if (existing !== null) {
    if (map !== undefined) {
      for (const [key, pending] of map) {
        const index = pending.delegationIds.indexOf(existing.id);
        if (index < 0) continue;
        pending.delegationIds.splice(index, 1);
        if (pending.delegationIds.length === 0) map.delete(key);
      }
    }
    return existing;
  }
  if (map === undefined || map.size === 0) return null;

  if (input.toolCallId !== undefined && input.toolCallId !== null) {
    const pending = map.get(input.toolCallId);
    if (pending === undefined) return null;
    const index = pending.delegationIds.findIndex(
      (id) => registry.delegations.get(id)?.taskId === null,
    );
    if (index < 0) {
      if (pending.delegationIds.every((id) => registry.delegations.get(id) === null)) {
        map.delete(input.toolCallId);
      }
      return null;
    }
    const delegationId = pending.delegationIds[index];
    if (delegationId === undefined) return null;
    const attached = registry.delegations.attachTask(delegationId, taskId);
    pending.delegationIds.splice(index, 1);
    if (pending.delegationIds.length === 0) map.delete(input.toolCallId);
    return attached;
  }

  return null;
}

/**
 * Root workspace registrations created for one intercepted launch, so rolling back a rejected call
 * removes a primary-parent or external-parent row it introduced without touching earlier rows.
 */
const launchCreatedRoots = new WeakMap<PendingDelegationLaunch, WorkspaceId[]>();

/** Root rows created by intercepted launches in one registry, kept until unreferenced rollback. */
const launchCreatedRootRegistrations = new WeakMap<Registry, Set<WorkspaceId>>();

function deleteRolledBackRows(
  registry: Registry,
  delegationIds: readonly DelegationId[],
  workspaceIds: readonly WorkspaceId[],
): void {
  const db = new DatabaseSync(registry.dbPath, { timeout: 5_000 });
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("BEGIN IMMEDIATE");
    try {
      const deleteDelegation = db.prepare("DELETE FROM delegations WHERE id = ?");
      for (const id of delegationIds) deleteDelegation.run(id);
      const deleteWorkspace = db.prepare("DELETE FROM workspaces WHERE id = ?");
      for (const id of workspaceIds) deleteWorkspace.run(id);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The transaction may already be gone; the original error is the useful one.
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

async function rollbackDelegation(
  state: RuntimeState,
  delegationId: DelegationId,
): Promise<boolean> {
  const registry = state.registry;
  if (registry === null) return false;
  const delegation = registry.delegations.get(delegationId);
  if (delegation === null) return false;
  // Only a launch that never received a native task id is still fully ours to undo.
  if (
    delegation.taskId !== null ||
    delegation.executionStatus !== "queued" ||
    delegation.integrationStatus !== "not_applicable"
  ) {
    return false;
  }
  const child =
    delegation.childWorkspaceId === null
      ? null
      : registry.workspaces.get(delegation.childWorkspaceId);
  // A child reused by a follow-up delegation belongs to the earlier delegation too: roll back
  // only this rejected delegation row, never the shared isolated worktree.
  const sharedChild =
    child !== null &&
    registry.delegations
      .list({ childWorkspaceId: child.id })
      .some((candidate) => candidate.id !== delegation.id);
  if (child !== null && !sharedChild) {
    const repository = registry.repositories.get(child.repositoryId);
    if (repository !== null) {
      const env = lifecycleEnv({ registry, config: state.config, lockDir: state.stateDir });
      if (await directoryExists(child.path)) {
        // The launch was rejected before the agent ran: removing this fresh child discards no work.
        await env.git.removeWorktree(repository.primaryPath, child.path, { force: true });
      }
      await env.git.runGit(
        repository.primaryPath,
        ["update-ref", "-d", childSnapshotRef(child.id)],
        { allowFailure: true },
      );
      if (child.branch !== null) {
        await env.git.runGit(
          repository.primaryPath,
          ["update-ref", "-d", `refs/heads/${child.branch}`],
          { allowFailure: true },
        );
      }
    }
  }
  deleteRolledBackRows(registry, [delegation.id], child === null || sharedChild ? [] : [child.id]);
  return true;
}

/**
 * Undo every delegation and child workspace created by one intercepted launch whose tool call the
 * host rejected or never executed. Attaches nothing and creates no integration.
 */
export async function rollbackRejectedLaunch(input: {
  state: RuntimeState;
  toolCallId: string;
}): Promise<boolean> {
  const registry = input.state.registry;
  const map = input.state.pendingLaunches;
  const pending = map?.get(input.toolCallId);
  if (registry === null || map === undefined || pending === undefined) return false;
  const createdRoots = new Set<WorkspaceId>(launchCreatedRoots.get(pending) ?? []);
  for (const delegationId of pending.delegationIds) {
    const delegation = registry.delegations.get(delegationId);
    if (delegation === null) continue;
    const parent = registry.workspaces.get(delegation.parentWorkspaceId);
    if (parent?.kind === "root") createdRoots.add(parent.id);
  }
  map.delete(input.toolCallId);
  launchCreatedRoots.delete(pending);
  let rolledBack = false;
  for (const delegationId of pending.delegationIds) {
    if (await rollbackDelegation(input.state, delegationId)) rolledBack = true;
  }
  const createdByLaunch = launchCreatedRootRegistrations.get(registry);
  const remainingPending = [...map.values()].flatMap((launch) => launch.delegationIds);
  const removableRoots = [...createdRoots].filter((rootId) => {
    if (createdByLaunch?.has(rootId) !== true) return false;
    if (registry.workspaces.get(rootId) === null) {
      createdByLaunch.delete(rootId);
      return false;
    }
    const hasDelegation = registry.delegations.list({ parentWorkspaceId: rootId }).length > 0;
    const hasChild = registry.workspaces
      .list()
      .some((workspace) => workspace.parentWorkspaceId === rootId);
    const hasPending = remainingPending.some(
      (delegationId) => registry.delegations.get(delegationId)?.parentWorkspaceId === rootId,
    );
    return !hasDelegation && !hasChild && !hasPending;
  });
  if (removableRoots.length > 0) {
    deleteRolledBackRows(registry, [], removableRoots);
    for (const rootId of removableRoots) createdByLaunch?.delete(rootId);
    rolledBack = true;
  }
  return rolledBack;
}

/** Native task id carried by a raw tool result or completion message payload. */
export function nativeTaskIdOfResult(result: unknown): string | null {
  if (!isRecord(result)) return null;
  return nativeDelegationTaskId(result);
}

/**
 * Retire delegations that can no longer report a terminal status because the session that
 * launched them is gone. Native agent tasks live inside their launching Pi session, so a row whose
 * session holds no live workspace lease is stale; leaving it `queued`/`running` blocks safe
 * points, decisions and cleanup for every later delegation of the same parent workspace.
 */
export function retireStaleDelegations(registry: Registry): DelegationRecord[] {
  const liveSessionIds = new Set(
    listLeases({ dbPath: registry.dbPath })
      .filter((lease) => isOwnerAlive({ pid: lease.ownerPid, startMarker: lease.ownerStartMarker }))
      .map((lease) => lease.ownerSessionId),
  );
  const retired: DelegationRecord[] = [];
  for (const delegation of registry.delegations.list()) {
    if (delegation.executionStatus !== "queued" && delegation.executionStatus !== "running") {
      continue;
    }
    const launching = delegation.launchingSessionId;
    if (launching !== null && liveSessionIds.has(launching)) continue;
    retired.push(registry.delegations.setExecutionStatus(delegation.id, "cancelled"));
  }
  return retired;
}

export interface CompletionInput {
  state: RuntimeState;
  toolName: string;
  /**
   * Identity of this completion event (the tool call id, or the background message identity), so a
   * duplicated delivery of the same native result captures once.
   */
  eventKey?: string;
  result: NativeDelegationResult & { details?: unknown; content?: unknown; isError: boolean };
}

/** What the parent model and the transcript read after a managed delegation finishes. */
export interface CompletionReport {
  /**
   * Plain-English block. The synchronous path appends it to the tool result content; the background
   * path replaces the completion message content with it. Both reach the parent model.
   */
  block: string;
}

/** Execution statuses that mean the delegation stopped; only those have a result to capture. */
const TERMINAL_EXECUTIONS: readonly ExecutionStatus[] = ["succeeded", "failed", "cancelled"];

/** Integration statuses a newer completion supersedes: captured but not yet decided. */
const UNDECIDED_INTEGRATIONS: readonly IntegrationStatus[] = ["pending", "conflict", "failed"];

/** Paths named in the block before it summarises the rest as `(+N more)`. */
const LISTED_PATHS = 5;

/** One retained result, as the block reports it. */
interface RetainedCompletion {
  /** The delegation as it was read inside the capture turn, after every earlier run finished. */
  delegation: DelegationRecord;
  childPath: string;
  parentPath: string;
  integrationId: string | null;
  changed: string[];
  protectedPaths: string[];
  empty: boolean;
}

function fileList(paths: readonly string[]): string {
  const sorted = [...paths].sort();
  const shown = sorted.slice(0, LISTED_PATHS);
  const more = sorted.length - shown.length;
  return `${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
}

/**
 * Run one capture of a delegation after the capture already in flight for it.
 *
 * Two completions of one delegation can overlap in time — the foreground tool result and the
 * background completion message of the same attempt, or a result the parent receives twice — and
 * each one captures and supersedes. Chaining them in memory keeps one capture in flight per
 * delegation: the queued run starts once the first finished, reads the registry again and
 * supersedes what it left behind, so a delegation never holds two `pending` records. The chain is
 * per process because one Pi process serves one session; `retainWorkerResult` takes no cross-process
 * lock of its own, so nothing here is claimed beyond this process.
 */
async function inCaptureTurn<T>(
  state: RuntimeState,
  delegationId: DelegationId,
  run: () => Promise<T>,
): Promise<T> {
  state.capturing ??= new Map<DelegationId, Promise<void>>();
  const prior = state.capturing.get(delegationId) ?? Promise.resolve();
  const started = prior.then(run);
  // The tail the next run waits on never rejects: one failed capture must not fail the queued one.
  const tail = started.then(
    () => undefined,
    () => undefined,
  );
  state.capturing.set(delegationId, tail);
  try {
    return await started;
  } finally {
    // Only the last run clears the chain; a queued run has replaced this entry already.
    if (state.capturing.get(delegationId) === tail) state.capturing.delete(delegationId);
  }
}

/**
 * Capture and retain the delta of one finished child workspace.
 *
 * A newer completion of the same delegation supersedes the changeset it still had undecided, so a
 * continued worker never leaves two pending integrations behind. The capture never commits and
 * never writes to the parent worktree. The delegation is read here, inside the capture turn of the
 * caller, so a run that waited for another one decides on the state that one left behind.
 */
async function retainCompletion(
  state: RuntimeState,
  delegationId: DelegationId,
): Promise<RetainedCompletion | null> {
  const registry = state.registry;
  if (registry === null) return null;
  const delegation = registry.delegations.get(delegationId);
  if (delegation === null) return null;
  if (delegation.childWorkspaceId === null) return null;
  const child = registry.workspaces.get(delegation.childWorkspaceId);
  const parent = registry.workspaces.get(delegation.parentWorkspaceId);
  if (child === null || child.kind === "root" || parent === null) return null;

  // An integration of this delegation is being published right now: superseding it would delete
  // the changeset it is publishing, and a second capture would leave two pending records behind.
  // One pending record per delegation, so a completion that arrives mid-integration captures
  // nothing and keeps what is already there.
  const inFlight = inFlightIntegrationOf(registry, delegation.id, child.id);
  if (inFlight !== null) {
    throw new Error(
      `an integration of this delegation (${inFlight.id}) is in flight, so this result was not captured again and nothing was discarded; one retained record per delegation is kept`,
    );
  }

  if (UNDECIDED_INTEGRATIONS.includes(delegation.integrationStatus)) {
    for (const integration of registry.integrations.listForWorkspace(child.id)) {
      if (integration.delegationId !== delegation.id) continue;
      if (!UNDECIDED_INTEGRATIONS.includes(integration.status)) continue;
      await discardChangeset({
        registry,
        integrationId: integration.id,
        stateDir: state.stateDir,
        reason: "superseded by a newer completion of the same delegation",
      });
    }
  }

  const retained = await retainWorkerResult({
    registry,
    config: state.config,
    childWorkspaceId: child.id,
    stateDir: state.stateDir,
    lockDir: state.stateDir,
  });
  return {
    delegation,
    childPath: child.path,
    parentPath: parent.path,
    integrationId: retained.integrationId,
    changed: retained.files.changed,
    protectedPaths: retained.unexpectedChanges.map((change) => change.path),
    empty: retained.empty,
  };
}

function retainedBlock(retained: RetainedCompletion): string {
  if (retained.empty) {
    // The isolated worktree is gone, so naming its path (or the parent's) only points at a
    // directory that can no longer be reviewed. Say what happened and nothing more.
    return `pi-workspaces: the ${retained.delegation.role} finished with no changes; isolated worktree removed.`;
  }
  const lines = [
    `pi-workspaces: candidate changes ${retained.integrationId} in isolated worktree ${retained.childPath}.`,
  ];
  if (retained.protectedPaths.length > 0) {
    lines.push(`Retained for diagnosis: ${fileList(retained.protectedPaths)}.`);
  }
  return lines.join("\n");
}

function unisolatedBlock(role: AgentRole, execution: ExecutionStatus, parentPath: string): string {
  return `pi-workspaces: the ${role} finished with execution status ${execution} without an isolated worktree. Nothing was retained or changed by the plugin; no integration record exists for it (parent workspace: ${parentPath}).`;
}

function retentionFailureBlock(input: {
  role: AgentRole;
  execution: ExecutionStatus;
  parentPath: string;
  childPath: string;
  reason: string;
}): string {
  return `pi-workspaces: the ${input.role} finished with execution status ${input.execution}, but its changes could not be retained: ${input.reason}. Nothing was applied to the parent worktree (${input.parentPath}). Review the child worktree (${input.childPath}) before deciding.`;
}

/**
 * Correlate one finished delegation, capture its result and report it to the parent.
 *
 * Returns the block the parent model reads, or null when the result is not a managed delegation, is
 * not correlated, has not finished, or was already captured. The child worktree is retained with a
 * `pending` integration; the parent worktree is never modified and nothing integrates on its own.
 */
export async function correlateCompletion(
  input: CompletionInput,
): Promise<CompletionReport | null> {
  try {
    return await correlateCompletionInner(input);
  } catch (error) {
    // A registry failure while observing or recording a completion must not throw out of the
    // `before_agent_start`, `tool_result` or `message_end` hooks that call this: report the
    // completion as not retained instead.
    const reason = error instanceof Error ? error.message : String(error);
    return {
      block: `pi-workspaces: the delegation finished but its completion was not retained: ${reason}. Nothing was applied to the parent worktree.`,
    };
  }
}

async function correlateCompletionInner(input: CompletionInput): Promise<CompletionReport | null> {
  const state = input.state;
  if (!state.config.enabled) return null;
  const registry = state.registry;
  if (registry === null) return null;
  if (!isDelegationTool(input.toolName)) return null;

  // A completion event is decided on its own identity before the native status is observed,
  // because observing writes that status: a replay of an event that was already handled would
  // otherwise overwrite the `running` mark a continuation just set, and the retained child would be
  // integrated or removed under the live attempt. So a handled event changes nothing at all, and an
  // event that is not handled below leaves its key available for a later valid delivery.
  const eventKey = input.eventKey ?? null;
  if (eventKey !== null) {
    state.handledEvents ??= new Set<string>();
    if (state.handledEvents.has(eventKey)) return null;
  }

  // A legacy non-managed row (for example an old verify delegation) is never observed, tracked or
  // reported: only a managed worker completion is ours.
  const resultTaskId = nativeDelegationTaskId(input.result);
  if (resultTaskId !== null) {
    const existing = registry.delegations.getByTaskId(resultTaskId);
    if (existing !== null && !MANAGED_ROLES.includes(existing.role)) return null;
  }
  const observation = state.adapter.observe({
    registry,
    result: input.result,
  });
  if (observation.delegationId === null) return null;
  const delegation = registry.delegations.get(observation.delegationId);
  if (delegation === null) return null;
  if (!MANAGED_ROLES.includes(delegation.role)) return null;
  let execution = delegation.executionStatus;
  // The host reports a worker that stopped mid-task as `partial`, which the adapter does not
  // map to an execution status, so the observation above leaves the delegation non-terminal
  // and the completion would be dropped without capturing anything. A partial worker has
  // finished: retain its changes exactly like a failed one (the block never claims success).
  if (
    !TERMINAL_EXECUTIONS.includes(execution) &&
    nativeDelegationFields(input.result).status === "partial"
  ) {
    execution = registry.delegations.setExecutionStatus(delegation.id, "failed").executionStatus;
  }
  if (!TERMINAL_EXECUTIONS.includes(execution)) return null;

  // Only an accepted event consumes its key. An event that was not correlated to a delegation, not
  // about a managed role, or not terminal yet is not a completion, so it must not make a later
  // valid completion that carries the same key look like a replay.
  if (eventKey !== null) {
    state.handledEvents ??= new Set<string>();
    state.handledEvents.add(eventKey);
  }

  // A delivery that carries no identity of its own is deduplicated on what it reports.
  if (eventKey === null) {
    const reportedKey = `${delegation.id}:${execution}`;
    if (state.completed.has(reportedKey)) return null;
    state.completed.add(reportedKey);
  }

  const parent = registry.workspaces.get(delegation.parentWorkspaceId);
  const parentPath = parent?.path ?? delegation.parentWorkspaceId;
  const child =
    delegation.childWorkspaceId === null
      ? null
      : registry.workspaces.get(delegation.childWorkspaceId);
  if (child === null || child.kind === "root") {
    return { block: unisolatedBlock(delegation.role, execution, parentPath) };
  }
  // A child that is already gone was decided by an earlier completion or reconciliation: nothing
  // is left to capture, so a replayed result never reports a second outcome.
  if (child.lifecycle === "archived") return null;

  try {
    const retained = await inCaptureTurn(state, delegation.id, () =>
      retainCompletion(state, delegation.id),
    );
    if (retained === null) return null;
    return { block: retainedBlock(retained) };
  } catch (error) {
    return {
      block: retentionFailureBlock({
        role: delegation.role,
        execution,
        parentPath,
        childPath: child.path,
        reason: error instanceof Error ? error.message : String(error),
      }),
    };
  }
}
