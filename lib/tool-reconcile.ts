/**
 * `candidate_changes`: the parent's decision surface for a finished worker's retained changes
 * (PRD 7 and 8, S20, S22, S26).
 *
 * A managed worker's changes are captured and retained in its own isolated child worktree;
 * nothing is ever applied on its own. This codemode-only tool is the one place the parent decides:
 * `integrate` applies retained changes at a safe boundary; `discard` permanently deletes them and
 * is only for work that is unwanted, obsolete or no longer applicable (fix useful candidates in
 * their own worktree, then integrate). Neither
 * action commits: staging and committing stay the parent's own Git work (S15). Both remove the
 * isolated child worktree once the changeset is settled (S16, S21). The parent reviews the
 * worktree path directly with ordinary tools.
 *
 * Root parent only: a session working in a worker or verify worktree is refused, and a managed
 * root may decide only integrations that belong to its own workspace or that it launched.
 */

import { SESSION_WORKTREE_ENTRY } from "./adoption.ts";
import type { PiToolDefinition, PiToolExecutionResult } from "./api.ts";
import { filesSessionWorktreeRoots } from "./extension-support/files-seams.ts";
import { runGit } from "./git/index.ts";
import { canonicalPath } from "./lifecycle/env.ts";
import {
  discardRetained,
  integrateRetained,
  type RetainedDecisionResult,
  type SafePointBlocker,
} from "./reconcile/index.ts";
import { loadChangesetRecord } from "./reconcile/store.ts";
import type { RuntimeState } from "./runtime.ts";

export const CANDIDATE_CHANGES_TOOL = "candidate_changes";

const ACTIONS = ["integrate", "discard"] as const;
type CandidateChangesAction = (typeof ACTIONS)[number];

/** Paths named before the rest are summarised as a count. */
const LISTED_PATHS = 10;

export interface ReconcileToolDeps {
  /** The live runtime of the session that registered the tool. */
  state: () => RuntimeState | null;
}

function text(value: string, details?: unknown): PiToolExecutionResult {
  return {
    content: [{ type: "text", text: value }],
    ...(details === undefined ? {} : { details }),
  };
}

function pathList(paths: readonly string[], empty: string): string {
  if (paths.length === 0) return empty;
  const sorted = [...paths].sort();
  const shown = sorted.slice(0, LISTED_PATHS);
  const more = sorted.length - shown.length;
  return `${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`;
}

function requireState(deps: ReconcileToolDeps): RuntimeState {
  const state = deps.state();
  if (state === null) {
    throw new Error(
      `${CANDIDATE_CHANGES_TOOL} is not available: pi-workspaces is not active in this session.`,
    );
  }
  return state;
}

/**
 * The decision belongs to the session owning a managed root workspace, or to the primary session
 * that owns the primary-parent integration it launched. A session working inside a worker or verify
 * worktree, a primary session deciding another parent's integration, or one that has no managed
 * workspace at all, is refused with the reason instead of being silently ignored.
 */
async function requireRootSession(
  state: RuntimeState,
  integrationId: string,
  registeredRoots: readonly string[] = [],
): Promise<void> {
  if (state.registry === null) {
    throw new Error(
      `${CANDIDATE_CHANGES_TOOL} needs the pi-workspaces registry, which is not open in this session.`,
    );
  }
  if (state.binding.kind === "managed") {
    const workspace = state.binding.workspace;
    if (workspace.kind !== "root") {
      throw new Error(
        `${CANDIDATE_CHANGES_TOOL} is for the root parent only: this session works in a ${workspace.kind} worktree (${workspace.path}).`,
      );
    }
    const integration = state.registry.integrations.get(integrationId);
    if (integration !== null) {
      const child =
        integration.workspaceId === workspace.id
          ? null
          : state.registry.workspaces.get(integration.workspaceId);
      const delegation =
        integration.delegationId === null
          ? null
          : state.registry.delegations.get(integration.delegationId);
      const belongsToWorkspace =
        integration.workspaceId === workspace.id ||
        delegation?.parentWorkspaceId === workspace.id ||
        child?.parentWorkspaceId === workspace.id;
      const launchedBySession = delegation?.launchingSessionId === state.sessionId;
      if (!belongsToWorkspace && !launchedBySession) {
        throw new Error(
          `${CANDIDATE_CHANGES_TOOL} belongs to the workspace that owns integration ${integrationId}; this session works in ${workspace.displayName} (${workspace.id}) and did not launch it, so the retained result was left untouched.`,
        );
      }
    }
    return;
  }
  if (state.binding.kind === "primary") {
    const integration = state.registry.integrations.get(integrationId);
    const child =
      integration === null ? null : state.registry.workspaces.get(integration.workspaceId);
    const delegation =
      integration?.delegationId === null || integration?.delegationId === undefined
        ? null
        : state.registry.delegations.get(integration.delegationId);
    const launchingSessionId = delegation?.launchingSessionId ?? null;
    if (
      delegation !== null &&
      launchingSessionId !== null &&
      launchingSessionId === state.sessionId
    ) {
      const parentId = delegation.parentWorkspaceId ?? child?.parentWorkspaceId ?? null;
      const parent = parentId === null ? null : state.registry.workspaces.get(parentId);
      if (parent !== null) {
        // A managed root workspace associated with this launching session is its own
        // parent worktree too: the session may be bound to the primary checkout while
        // still carrying that root association (e.g. it wrote the ODD from primary).
        const associatedWorkspaceIds = new Set(
          state.registry.associations
            .listForSession(state.sessionId)
            .map((association) => association.workspaceId),
        );
        if (parent.kind === "root" && associatedWorkspaceIds.has(parent.id)) return;
        // A root this session explicitly registered through the host
        // `session_worktree_register` tool is its parent worktree too: a resumed
        // primary-bound session carries no association row for a root it only
        // registered (and launched into), so the registration is what counts.
        const parentCanonical =
          parent.kind === "root" && registeredRoots.length > 0
            ? await canonicalPath(parent.path)
            : null;
        if (parentCanonical !== null) {
          const canonicalRoots = await Promise.all(
            registeredRoots.map((root) => canonicalPath(root)),
          );
          if (canonicalRoots.includes(parentCanonical)) return;
        }
        const primaryPath = state.repository?.primaryPath ?? state.binding.primaryPath;
        if (primaryPath !== null) {
          const [parentPath, primaryCanonical] = await Promise.all([
            parentCanonical ?? canonicalPath(parent.path),
            canonicalPath(primaryPath),
          ]);
          if (parentPath === primaryCanonical) return;
        }
      }
      // This session DID launch the result; the refusal is about the parent workspace,
      // so say that instead of claiming the session did not launch it.
      throw new Error(
        `${CANDIDATE_CHANGES_TOOL}: this session launched this result, but its parent workspace ${
          parent === null
            ? "was not recorded"
            : `(${parent.displayName} ${parent.id} at ${parent.path}) is not associated with this session and is not the primary checkout`
        }, so the retained result was left untouched. Run ${CANDIDATE_CHANGES_TOOL} from the owning root session; nothing was changed.`,
      );
    }
    if (delegation !== null) {
      throw new Error(
        `${CANDIDATE_CHANGES_TOOL} belongs to the session that launched this result${
          launchingSessionId === null
            ? " (no launching session was recorded)"
            : ` (${launchingSessionId})`
        }; this primary session (${state.sessionId}) did not launch it, so the retained result was left untouched.`,
      );
    }
  }
  throw new Error(
    `${CANDIDATE_CHANGES_TOOL} runs in a managed root workspace only: this session is ${state.binding.kind}, so the parent decision belongs to the session that owns the worktree.`,
  );
}

function parseAction(params: Record<string, unknown>): CandidateChangesAction {
  const action = params.action;
  if (typeof action !== "string" || !ACTIONS.includes(action as CandidateChangesAction)) {
    throw new Error(
      `${CANDIDATE_CHANGES_TOOL} needs an action of ${ACTIONS.join(", ")}; received ${JSON.stringify(action)}.`,
    );
  }
  return action as CandidateChangesAction;
}

function parseId(params: Record<string, unknown>): string {
  const id = params.id;
  if (typeof id !== "string" || id.trim() === "") {
    throw new Error(
      `${CANDIDATE_CHANGES_TOOL} needs the id of the retained integration to decide, e.g. ${CANDIDATE_CHANGES_TOOL}({ action: "integrate", id: "<integration id>" }).`,
    );
  }
  return id.trim();
}

function paramsOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${CANDIDATE_CHANGES_TOOL} received no parameters.`);
  }
  return value as Record<string, unknown>;
}

interface CandidateChangeStats {
  additions: number;
  deletions: number;
}

interface DecisionMeta {
  /** Parent workspace path the changeset is merged into; null when the record is gone. */
  parentPath: string | null;
  /** Added/deleted line counts of the retained delta; null when they cannot be read. */
  stats: CandidateChangeStats | null;
}

/** Line counts of the retained delta (`baseTreeHash` → `resultTreeHash`), computed BEFORE deciding. */
async function retainedDecisionMeta(
  state: RuntimeState,
  integrationId: string,
): Promise<DecisionMeta> {
  try {
    const record = await loadChangesetRecord(state.stateDir, integrationId);
    if (record === null) return { parentPath: null, stats: null };
    const meta: DecisionMeta = { parentPath: record.repoPath, stats: null };
    const diff = await runGit(
      record.repoPath,
      ["diff", "--numstat", record.descriptor.baseTreeHash, record.descriptor.resultTreeHash],
      { allowFailure: true },
    );
    if (diff.code !== 0) return meta;
    let additions = 0;
    let deletions = 0;
    for (const line of diff.stdout.split("\n")) {
      const [added, deleted] = line.split("\t");
      const add = Number.parseInt(added ?? "", 10);
      const del = Number.parseInt(deleted ?? "", 10);
      if (Number.isFinite(add)) additions += add;
      if (Number.isFinite(del)) deletions += del;
    }
    meta.stats = { additions, deletions };
    return meta;
  } catch {
    return { parentPath: null, stats: null };
  }
}

function blockerText(blocker: SafePointBlocker): string {
  const id = blocker.id ?? "unknown";
  switch (blocker.kind) {
    case "in_flight_writer":
      return `writer still running (${id})`;
    case "live_writer_lease":
      return `writer lease still live (${id})`;
    case "parent_mid_turn":
      return "the parent session is mid-turn";
    case "parent_missing":
      return `the parent workspace (${id}) is missing`;
    default:
      return String(blocker.kind);
  }
}

function decisionReport(decision: RetainedDecisionResult, meta: DecisionMeta): string {
  // A refused decision touched nothing: the reason is the whole report.
  if (decision.refusedReason !== null) return decision.refusedReason;
  const counts = meta.stats === null ? "" : `+${meta.stats.additions} -${meta.stats.deletions} `;
  const clean =
    !decision.idempotent &&
    decision.conflictPaths.length === 0 &&
    decision.unexpectedChanges.length === 0 &&
    decision.childRetainedReason === null;
  if (clean && decision.action === "integrate" && decision.applied && meta.parentPath !== null) {
    return `integrated: ${counts}changes merged in ${meta.parentPath}`;
  }
  if (clean && decision.action === "discard") {
    return `discarded: ${counts}changes deleted`;
  }
  const lines = [
    `Integration ${decision.integrationId}: ${decision.action} finished with status ${decision.status}.`,
  ];
  if (decision.action === "integrate") {
    lines.push(
      decision.applied
        ? "Applied to the parent worktree at a safe boundary. Nothing was committed: staging and committing are yours."
        : "Nothing was applied to the parent worktree.",
    );
    lines.push(`Changed files applied: ${pathList(decision.changedPaths, "none")}.`);
    if (decision.conflictPaths.length > 0) {
      lines.push(`Conflicting paths: ${pathList(decision.conflictPaths, "none")}.`);
    }
    const blockers = decision.outcome?.safePointBlockers ?? [];
    if (blockers.length > 0) {
      lines.push(`Waiting at a safe point: ${blockers.map(blockerText).join("; ")}.`);
      lines.push("Nothing was applied yet; retry candidate_changes once that writer settles.");
    }
  } else {
    lines.push("The retained change was discarded and nothing was applied to the parent worktree.");
  }
  if (decision.unexpectedChanges.length > 0) {
    lines.push(
      `Retained for diagnosis (a worker never reconciles its own changes): ${pathList(
        decision.unexpectedChanges.map((change) => change.path),
        "none",
      )}.`,
    );
  }
  lines.push(
    decision.removedPath === null
      ? `The child worktree stayed: ${decision.childRetainedReason ?? "it was already gone"}.`
      : `The child worktree was removed: ${decision.removedPath}.`,
  );
  if (decision.idempotent) {
    lines.push("This integration had already been decided; this call only reported its outcome.");
  }
  return lines.join("\n");
}

/** The tool definition `install()` registers. Kept separate so tests drive it without the host. */
export function candidateChangesToolDefinition(deps: ReconcileToolDeps): PiToolDefinition {
  return {
    name: CANDIDATE_CHANGES_TOOL,
    label: "Candidate changes",
    description:
      "Integrate a finished worker's retained candidate changes into your current worktree at a safe boundary, or discard them and their isolated worktree; neither action commits or stages, and never remove a candidate worktree manually.",
    exposure: "codemode",
    promptSnippet: `Integrate or discard worker candidate changes (${CANDIDATE_CHANGES_TOOL})`,
    promptGuidelines: [
      `Use ${CANDIDATE_CHANGES_TOOL} to integrate a useful candidate change or discard one only when the whole change is unwanted, obsolete or no longer applicable. Apply corrections in the candidate's own worktree; never discard useful work just to start over.`,
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action", "id"],
      properties: {
        action: {
          type: "string",
          enum: [...ACTIONS],
          description:
            "integrate applies the retained changes to your current worktree; discard permanently deletes them and the isolated worktree.",
        },
        id: {
          type: "string",
          description:
            "Integration id named by the worker's completion block (not the worktree path).",
        },
      },
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = paramsOf(params);
      const state = requireState(deps);
      const action = parseAction(input);
      const integrationId = parseId(input);
      const registry = state.registry;
      if (registry === null) {
        throw new Error(`${CANDIDATE_CHANGES_TOOL} needs the pi-workspaces registry.`);
      }
      const registeredRoots = filesSessionWorktreeRoots(ctx, SESSION_WORKTREE_ENTRY);
      await requireRootSession(state, integrationId, registeredRoots);
      const meta = await retainedDecisionMeta(state, integrationId);
      const options = {
        registry,
        config: state.config,
        integrationId,
        stateDir: state.stateDir,
        lockDir: state.stateDir,
      };

      // `integrateRetained`/`discardRetained` never commit and never stage for a commit: they
      // publish the retained changeset into the parent worktree and settle the child worktree.
      const decision =
        action === "integrate"
          ? await integrateRetained({ ...options, verifier: null })
          : await discardRetained(options);
      return text(decisionReport(decision, meta), {
        integrationId,
        status: decision.status,
        applied: decision.applied,
        ...(decision.refusedReason === null ? {} : { refused: decision.refusedReason }),
        ...(decision.outcome?.safePointBlockers === undefined
          ? {}
          : { safePointBlockers: decision.outcome.safePointBlockers }),
      });
    },
  };
}
