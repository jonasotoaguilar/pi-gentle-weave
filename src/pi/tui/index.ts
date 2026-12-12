/**
 * Public surface of the `/workspace` manager TUI (PRD 4.6).
 *
 * `createWorkspaceManager` in `src/pi/manager.ts` wires these pieces to `ctx.ui.custom`; tests drive
 * the component, the loader and the render function directly with real terminal key sequences.
 */

export {
  createManagerActions,
  SESSION_RENAME_UNAVAILABLE,
  SESSION_SWITCH_UNAVAILABLE,
} from "./actions.ts";
export { createManagerComponent } from "./component.ts";
export { errorMessage } from "./errors.ts";
export { loadManagerData } from "./loader.ts";
export {
  loadOddRows,
  readOddProgress,
  sessionOddView,
  UNKNOWN_ODD,
  workspaceOddPaths,
} from "./odd.ts";
export {
  hasWorkIdentity,
  matchesStatusFilter,
  nextStatusFilter,
  workspaceStatus,
} from "./status.ts";
export type {
  ActionResult,
  CleanupActionResult,
  ExternalRow,
  ManagerActions,
  ManagerComponent,
  ManagerComponentFactory,
  ManagerComponentResult,
  ManagerCustomUi,
  ManagerData,
  ManagerKeybindings,
  ManagerStatus,
  ManagerTheme,
  ManagerTui,
  ManagerViewState,
  OddRow,
  Pane,
  SessionOddView,
  SessionRow,
  StatusFilter,
  WorkspaceRow,
} from "./types.ts";
export { STATUS_FILTERS } from "./types.ts";
export type { EntryLine, EntryList, ManagerEntry, RenderInput } from "./view.ts";
export {
  actionBar,
  DEFAULT_VIEWPORT,
  formatAge,
  NARROW_WIDTH,
  renderManager,
  scrollOffset,
  selectedEntry,
  visibleEntries,
} from "./view.ts";
