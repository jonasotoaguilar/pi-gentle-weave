/**
 * ODD event classification (PRD 4.3).
 *
 * Only a creation, an explicit selection for execution, or an edit confirmed to belong to
 * active ODD work establishes ownership/identity. Reading, listing, an existing document or
 * a document inherited from the base never does; an edit that is not confirmed to belong to
 * the active ODD work does not either.
 */

export const QUALIFYING_ODD_EVENTS = [
  "created",
  "selected_for_execution",
  "confirmed_edit",
] as const;
export const NON_QUALIFYING_ODD_EVENTS = [
  "read",
  "listed",
  "exists",
  "inherited",
  "unconfirmed_edit",
] as const;

export type QualifyingOddEventKind = (typeof QUALIFYING_ODD_EVENTS)[number];
export type NonQualifyingOddEventKind = (typeof NON_QUALIFYING_ODD_EVENTS)[number];
export type OddEventKind = QualifyingOddEventKind | NonQualifyingOddEventKind;

export interface OddEvent {
  /** Adapter-reported kind. Unknown kinds are never qualifying. */
  kind: string;
}

export interface OddEventClassification {
  kind: string;
  /** True only for ownership/identity-qualifying events. */
  qualifying: boolean;
}

export function classifyOddEvent(event: OddEvent): OddEventClassification {
  return {
    kind: event.kind,
    qualifying: (QUALIFYING_ODD_EVENTS as readonly string[]).includes(event.kind),
  };
}

/** Progress shown for a shared workspace ODD is current; a session record is a snapshot. */
export type OddProgressSource = "current" | "historical_snapshot";
export type OddProgressOrigin = "workspace_active_odd" | "session_snapshot";

export function progressSource(origin: OddProgressOrigin): OddProgressSource {
  return origin === "workspace_active_odd" ? "current" : "historical_snapshot";
}
