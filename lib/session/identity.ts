/**
 * One-time session identity fallback (PRD 4.3).
 *
 * The check is independent of workspace identity and runs at most once per Pi session ID, across
 * workspace switches, ODD changes, relocation, archiving and resume. The outcome is persisted
 * (`pending`, `preserved`, `assigned`, `unavailable`): an identity that already exists is
 * preserved, otherwise the intent is journalled before the conditional title write, and an
 * interrupted intent is finished idempotently with the title it already decided.
 */

import { basename } from "node:path";
import { WorkspaceNotFoundError } from "../lifecycle/index.ts";
import type { IdentityTransition, Registry } from "../registry/index.ts";
import type {
  SessionId,
  SessionIdentityOutcome,
  SessionRecord,
  WorkspaceId,
  WorkspaceRecord,
} from "../types.ts";
import { errorMessage } from "./paths.ts";

/** The verified supported identity interface of the agent runtime. */
export interface SessionIdentityApi {
  /** Current visible title, or null when it is unknown or empty. */
  getTitle?(): Promise<string | null>;
  /** Conditional title write; resolves false when another identity was set meanwhile. */
  setTitle(title: string): Promise<boolean | undefined>;
}

export interface SessionIdentityInput {
  sessionId: SessionId;
  workspaceId: WorkspaceId;
  registry: Registry;
  /** Session file path, recorded on a row this call creates. */
  sessionFile?: string | null;
  /** Visible session name, recorded on a row this call creates. */
  sessionName?: string | null;
  /** Null or undefined when the runtime exposes no supported identity interface. */
  identityApi?: SessionIdentityApi | null;
  /** Title of the active ODD when the caller already parsed it. */
  oddTitle?: string | null;
}

export interface SessionIdentityResult {
  /** Persisted outcome of the one-time check. */
  outcome: SessionIdentityOutcome;
  title: string | null;
  /** Journal entry of the intent, null when no intent was opened. */
  journalId: number | null;
  /** True when this call wrote the session title. */
  assigned: boolean;
  reason: string;
}

const TITLE_LIMIT = 80;

export async function sessionIdentity(input: SessionIdentityInput): Promise<SessionIdentityResult> {
  const workspace = input.registry.workspaces.get(input.workspaceId);
  if (workspace === null) throw new WorkspaceNotFoundError(input.workspaceId);
  // Register the session when it is new; an existing record keeps its own repository and identity.
  const session =
    input.registry.sessions.get(input.sessionId) ??
    input.registry.sessions.upsert({
      id: input.sessionId,
      repositoryId: workspace.repositoryId,
      file: input.sessionFile ?? null,
      name: input.sessionName ?? null,
    });

  if (session.identity !== "pending") {
    return {
      outcome: session.identity,
      title: session.name,
      journalId: null,
      assigned: false,
      reason: `the one-time identity check is already ${session.identity} for this session`,
    };
  }

  const registered = meaningfulTitle(session.name);
  if (registered !== null) {
    return settle(
      input,
      "preserved",
      registered,
      null,
      "the session already has a meaningful identity, so it was preserved",
    );
  }

  const api = input.identityApi ?? null;
  if (api === null) {
    return settle(
      input,
      "unavailable",
      null,
      null,
      "no supported identity interface is available, so the session is left untouched",
    );
  }

  const decided =
    session.intendedTitle !== null
      ? session.intendedTitle
      : deriveSessionTitle(workspace, input.oddTitle ?? null);
  if (decided === null) {
    return settle(
      input,
      "unavailable",
      null,
      null,
      "no ODD identity is available to derive a session title from, so the session is left untouched",
    );
  }

  const visible = meaningfulTitle(await readTitle(api));
  if (visible !== null) {
    return settle(
      input,
      "preserved",
      visible,
      null,
      "the runtime already shows a meaningful session identity, so it was preserved",
    );
  }

  // The intended title is durable before any mutation, so a crash cannot trigger a new decision.
  const intent = input.registry.sessions.beginIdentityIntent(input.sessionId, decided);
  const title = intent.session.intendedTitle ?? decided;

  // Recheck after journaling: an identity that appeared meanwhile is never overwritten.
  const appeared = meaningfulTitle(await readTitle(api));
  if (appeared !== null) {
    return settle(
      input,
      "preserved",
      appeared,
      intent.journalId,
      "an identity appeared before the conditional write, so it was preserved",
    );
  }

  let written: boolean;
  try {
    written = (await api.setTitle(title)) !== false;
  } catch (error) {
    return {
      outcome: "pending",
      title: intent.session.name,
      journalId: intent.journalId,
      assigned: false,
      reason: `the identity assignment failed and stays recoverable: ${errorMessage(error)}`,
    };
  }

  if (!written) {
    const raced = meaningfulTitle(await readTitle(api));
    if (raced !== null) {
      return settle(
        input,
        "preserved",
        raced,
        intent.journalId,
        "the conditional title write lost the race, so the existing identity was preserved",
      );
    }
    return settle(
      input,
      "unavailable",
      null,
      intent.journalId,
      "the conditional title write was refused and no identity is visible, so the session is left untouched",
    );
  }

  const completed = input.registry.sessions.completeIdentityIntent(
    input.sessionId,
    intent.journalId,
    transition("assigned", title),
  );
  if (completed === null) {
    const current = input.registry.sessions.get(input.sessionId);
    return {
      outcome: current?.identity ?? "pending",
      title: current?.name ?? null,
      journalId: intent.journalId,
      assigned: false,
      reason: "the identity intent was completed elsewhere, so the stored outcome is reported",
    };
  }
  return {
    outcome: "assigned",
    title: completed.name,
    journalId: intent.journalId,
    assigned: true,
    reason: `the session title was set to "${completed.name ?? title}" from its ODD identity`,
  };
}

/**
 * Readable session title derived from the active ODD: the parsed ODD title when the caller knows
 * it, otherwise the document name. Null when the workspace has no ODD identity to derive from.
 */
export function deriveSessionTitle(
  workspace: WorkspaceRecord,
  oddTitle: string | null,
): string | null {
  const declared = meaningfulTitle(oddTitle);
  if (declared !== null) return declared;
  const path = workspace.activeOdd ?? workspace.primaryOdd?.path ?? null;
  if (path === null) return null;
  const file = basename(path).replace(/\.md$/i, "");
  const words = file.replace(/[-_]+/g, " ").trim();
  if (words === "") return null;
  // 'task-panel' becomes 'Task panel': the identity reads like a title, not a slug.
  return meaningfulTitle(`${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`);
}

function meaningfulTitle(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const flattened = value.replace(/\s+/g, " ").trim();
  if (flattened === "") return null;
  return flattened.length > TITLE_LIMIT ? flattened.slice(0, TITLE_LIMIT).trim() : flattened;
}

async function readTitle(api: SessionIdentityApi): Promise<string | null> {
  if (typeof api.getTitle !== "function") return null;
  try {
    return await api.getTitle();
  } catch {
    return null;
  }
}

function transition(outcome: SessionIdentityOutcome, name: string | null): IdentityTransition {
  return name === null ? { outcome } : { outcome, name };
}

/** Persist the outcome of the check, finishing an open intent when one exists. */
function settle(
  input: SessionIdentityInput,
  outcome: SessionIdentityOutcome,
  title: string | null,
  journalId: number | null,
  reason: string,
): SessionIdentityResult {
  const stored: SessionRecord | null =
    journalId === null
      ? input.registry.sessions.compareAndSetIdentity(
          input.sessionId,
          "pending",
          transition(outcome, title),
        )
      : input.registry.sessions.completeIdentityIntent(
          input.sessionId,
          journalId,
          transition(outcome, title),
        );
  if (stored === null) {
    const current = input.registry.sessions.get(input.sessionId);
    return {
      outcome: current?.identity ?? outcome,
      title: current?.name ?? title,
      journalId,
      assigned: false,
      reason,
    };
  }
  return { outcome: stored.identity, title: stored.name, journalId, assigned: false, reason };
}
