/**
 * `worker_reconcile`: the parent's decision surface for a finished worker's retained changes
 * (PRD 7 and 8, S12, S15, S16).
 *
 * A managed worker's changes are captured and retained in its own child worktree; nothing is ever
 * applied on its own. This tool is the one place the parent decides: `inspect` reports what is
 * retained, `integrate` applies it at a safe boundary and `discard` drops it. Neither action
 * commits: staging and committing stay the parent's own Git work (S15). Both integrate and discard
 * remove the isolated child worktree once the changeset is settled (S16, S21).
 *
 * Root only: a session working in a worker or verify worktree is refused, because the decision
 * belongs to the session that owns the parent worktree.
 */

import type { PiToolDefinition, PiToolExecutionResult } from "./api.ts";
import { canonicalPath } from "./lifecycle/env.ts";
import {
  discardRetained,
  inspectRetained,
  integrateRetained,
  type RetainedDecisionResult,
  type RetainedInspection,
} from "./reconcile/index.ts";
import type { RuntimeState } from "./runtime.ts";

export const RECONCILE_TOOL = "worker_reconcile";

const ACTIONS = ["inspect", "integrate", "discard"] as const;
type ReconcileAction = (typeof ACTIONS)[number];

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
      `${RECONCILE_TOOL} is not available: pi-workspaces is not active in this session.`,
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
async function requireRootSession(state: RuntimeState, integrationId: string): Promise<void> {
  if (state.registry === null) {
    throw new Error(
      `${RECONCILE_TOOL} needs the pi-workspaces registry, which is not open in this session.`,
    );
  }
  if (state.binding.kind === "managed") {
    if (state.binding.workspace.kind !== "root") {
      throw new Error(
        `${RECONCILE_TOOL} is for the root parent only: this session works in a ${state.binding.workspace.kind} worktree (${state.binding.workspace.path}).`,
      );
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
      const primaryPath = state.repository?.primaryPath ?? state.binding.primaryPath;
      if (parent !== null && primaryPath !== null) {
        const [parentPath, primaryCanonical] = await Promise.all([
          canonicalPath(parent.path),
          canonicalPath(primaryPath),
        ]);
        if (parentPath === primaryCanonical) return;
      }
    }
    if (delegation !== null) {
      throw new Error(
        `${RECONCILE_TOOL} belongs to the session that launched this result${
          launchingSessionId === null
            ? " (no launching session was recorded)"
            : ` (${launchingSessionId})`
        }; this primary session (${state.sessionId}) did not launch it, so the retained result was left untouched.`,
      );
    }
  }
  throw new Error(
    `${RECONCILE_TOOL} runs in a managed root workspace only: this session is ${state.binding.kind}, so the parent decision belongs to the session that owns the worktree.`,
  );
}

function parseAction(params: Record<string, unknown>): ReconcileAction {
  const action = params.action;
  if (typeof action !== "string" || !ACTIONS.includes(action as ReconcileAction)) {
    throw new Error(
      `${RECONCILE_TOOL} needs an action of ${ACTIONS.join(", ")}; received ${JSON.stringify(action)}.`,
    );
  }
  return action as ReconcileAction;
}

function parseId(params: Record<string, unknown>): string {
  const id = params.id;
  if (typeof id !== "string" || id.trim() === "") {
    throw new Error(
      `${RECONCILE_TOOL} needs the id of the retained integration to decide, e.g. ${RECONCILE_TOOL}({ action: "inspect", id: "<integration id>" }).`,
    );
  }
  return id.trim();
}

function paramsOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${RECONCILE_TOOL} received no parameters.`);
  }
  return value as Record<string, unknown>;
}

function inspectReport(inspection: RetainedInspection): string {
  const lines = [
    `Integration ${inspection.integrationId}: status ${inspection.status}.`,
    `Child worktree ${inspection.workspacePath ?? "unknown"}: ${inspection.workspacePresent ? "present" : "already removed"}.`,
    `Changed files: ${pathList(inspection.files.changed, "none")}.`,
  ];
  if (inspection.files.conflicts.length > 0) {
    lines.push(`Conflicting paths: ${pathList(inspection.files.conflicts, "none")}.`);
  }
  lines.push(
    `Retained changeset: ${inspection.retained ? inspection.changesetPath : "no longer retained"}.`,
    `Applied to the parent worktree: ${inspection.applied ? "yes" : "no"}.`,
  );
  if (inspection.recoveryActions.length > 0) {
    lines.push(`Recovery actions: ${inspection.recoveryActions.join(", ")}.`);
  }
  if (
    inspection.status === "pending" ||
    inspection.status === "conflict" ||
    inspection.status === "failed"
  ) {
    lines.push(
      `Decide with ${RECONCILE_TOOL}({ action: "integrate", id: "${inspection.integrationId}" }) or ${RECONCILE_TOOL}({ action: "discard", id: "${inspection.integrationId}" }).`,
    );
  }
  return lines.join("\n");
}

function decisionReport(decision: RetainedDecisionResult): string {
  // A refused decision touched nothing: the reason is the whole report.
  if (decision.refusedReason !== null) return decision.refusedReason;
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
export function reconcileToolDefinition(deps: ReconcileToolDeps): PiToolDefinition {
  return {
    name: RECONCILE_TOOL,
    label: "Reconcile worker changes",
    description:
      "Decide what happens to a finished worker's retained changes. inspect reports the retained changeset, integrate applies it to the parent worktree and discard drops it; integrate never commits, and integrate and discard remove the isolated child worktree once settled. Root parent only.",
    promptSnippet: "Inspect, integrate or discard a worker's retained changes (worker_reconcile)",
    promptGuidelines: [
      `Use ${RECONCILE_TOOL} to decide a finished worker's retained changes; it never commits.`,
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action", "id"],
      properties: {
        action: { type: "string", enum: [...ACTIONS] },
        id: {
          type: "string",
          description: "Integration id named by the completion block of the finished worker.",
        },
      },
    },
    async execute(_toolCallId, params) {
      const input = paramsOf(params);
      const state = requireState(deps);
      const action = parseAction(input);
      const integrationId = parseId(input);
      const registry = state.registry;
      if (registry === null) {
        throw new Error(`${RECONCILE_TOOL} needs the pi-workspaces registry.`);
      }
      await requireRootSession(state, integrationId);
      const options = {
        registry,
        config: state.config,
        integrationId,
        stateDir: state.stateDir,
        lockDir: state.stateDir,
      };

      if (action === "inspect") {
        const inspection = await inspectRetained({
          registry,
          integrationId,
          stateDir: state.stateDir,
        });
        return text(inspectReport(inspection), { integrationId, status: inspection.status });
      }

      // `integrateRetained`/`discardRetained` never commit and never stage for a commit: they
      // publish the retained changeset into the parent worktree and settle the child worktree.
      const decision =
        action === "integrate"
          ? await integrateRetained({ ...options, verifier: null })
          : await discardRetained(options);
      return text(decisionReport(decision), {
        integrationId,
        status: decision.status,
        applied: decision.applied,
        ...(decision.refusedReason === null ? {} : { refused: decision.refusedReason }),
      });
    },
  };
}
