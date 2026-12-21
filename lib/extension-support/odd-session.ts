// The ODD attribution of the CURRENT session, behind ONE process-wide slot.
//
// Three values belong to a session's ODD work: the RECORD of the documents this session wrote or
// edited (`lib/odd-panel/odd-session.ts`), the NAMES it is associated with — the one scope the rail draws
// (`lib/odd-panel/odd-rail-model.ts`) — and the rail's immediate-REFRESH request, which a touch asks for so
// the document it just wrote shows first. The attribution writes all three from the `tool_result` and
// `session_start` observations, and the ODD rail reads them every time it draws.
//
// Pi loads every entry with its own module instances (jiti with its module cache disabled), so a `let` in a
// module is one record per ENTRY: the touches one file recorded would be invisible to a rail loaded
// from another, and a refresh a touch asked for would never reach the section. `processSlot` makes
// them one per process.
//
// The association is ONE Set, refilled IN PLACE by `replaceOddAssociated` and never swapped for
// another one, so a reader that took the Set once keeps seeing the live names. `startOddSession` is
// what a registration episode begins with: the same empty attribution a freshly loaded module had.
//
// Nothing here reaches `lib/`: this module is loaded OUTSIDE an entry's own import graph by the test
// fixture, so a `libRequire` in here would be a SECOND lib-seam instance whose first read purges the
// require cache the entry already bound. The record arrives as an opaque value instead.
import { processSlot } from "./process-slot.ts";

/** The three values two entries share: the session's record, its names, and the refresh they ask for. */
export interface OddSessionSeam {
  /** The record of this session, `null` until one is built. */
  session: any;
  /** The ODD names this session is associated with: one Set for the process, refilled in place. */
  associated: Set<string>;
  /** The immediate refresh a touch asks the rail for, `null` until a section binds one. */
  refresh: (() => void) | null;
}

export function oddSessionSeam(): OddSessionSeam {
  return processSlot<OddSessionSeam>("odd-worktree/odd-session/v1", () => ({
    session: null,
    associated: new Set<string>(),
    refresh: null,
  }));
}

/** The record of this session, `null` until one is built. */
export function oddSessionRecord(): any {
  return oddSessionSeam().session;
}

/**
 * One registration episode: this session's record, no association and no section bound. A factory
 * call starts from the empty attribution a freshly loaded module had, so a second load in one process
 * never inherits the session it replaced — its record, its names or its refresh.
 */
export function startOddSession(session: any): void {
  const seam = oddSessionSeam();
  seam.session = session;
  seam.associated.clear();
  seam.refresh = null;
}

/** The names this session is associated with: the live Set itself, never a copy of it. */
export function oddAssociatedNames(): Set<string> {
  return oddSessionSeam().associated;
}

/** Replaces the association in place; a name the new set does not carry is gone. */
export function replaceOddAssociated(names: Iterable<string>): void {
  const { associated } = oddSessionSeam();
  associated.clear();
  for (const name of names) associated.add(name);
}

/** What the entry that registers the rail installs, and what its teardown unsets. */
export function setOddSessionRefresh(request: unknown): void {
  oddSessionSeam().refresh = typeof request === "function" ? (request as () => void) : null;
}

/** Ask for the one refresh a touch earns. An unset request is a no-op, and a throwing one costs nothing. */
export function requestOddSessionRefresh(): void {
  const { refresh } = oddSessionSeam();
  if (refresh === null) return;
  try {
    refresh();
  } catch {
    // A section that cannot refresh never costs the record it was asked for.
  }
}
