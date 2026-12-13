/**
 * Session module (PRD 4.2, 4.3, 4.5): routing of conversations to workspaces, first ODD binding with
 * one-time naming, the one-time session identity fallback, conversation moves, project session
 * discovery and restoration of an archived workspace.
 *
 * Every function is Pi-independent. Decisions are returned as explicit actions so the Pi
 * integration layer performs the runtime work itself.
 */

export type { BindOddAction, BindOddInput, BindOddResult } from "./bind.ts";
export { bindOdd, findOddOwner } from "./bind.ts";
export type {
  DiscoveredSession,
  DiscoverProjectSessionsInput,
  SessionClassification,
  SessionDiscoveryResult,
  SessionImportAdded,
  SessionImportCollision,
  SessionImportReport,
  SessionImportSkipped,
} from "./discover.ts";
export { discoverProjectSessions } from "./discover.ts";
export type {
  SessionIdentityApi,
  SessionIdentityInput,
  SessionIdentityResult,
} from "./identity.ts";
export { deriveSessionTitle, sessionIdentity } from "./identity.ts";
export type {
  MoveConversationInput,
  MoveConversationResult,
  MovedWorkspaceSummary,
  PendingMoveGateInput,
  PendingMoveGateResult,
  StaleContextInput,
  StaleContextNotice,
} from "./move.ts";
export {
  gatePendingMoveToolCall,
  moveConversation,
  movedModelMessage,
  movedNotice,
  staleContextNotice,
} from "./move.ts";
export type {
  ContinueElsewhere,
  RestoreArchivedWorkspaceInput,
  RestoreRefusal,
  RestoreRefusalCode,
  RestoreResult,
  RestoreSuccess,
} from "./restore.ts";
export { restoreArchivedWorkspace } from "./restore.ts";
export type {
  SessionRecoveryTarget,
  SessionRoute,
  SessionRouteAction,
  SessionRouteInput,
} from "./route.ts";
export { routeSession } from "./route.ts";
export type {
  RoutedSessionFile,
  RoutedSessionHeader,
  WriteRoutedSessionFileInput,
} from "./routed-file.ts";
export { writeRoutedSessionFile } from "./routed-file.ts";
