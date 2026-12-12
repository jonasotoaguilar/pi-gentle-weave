/**
 * Session module (PRD 4.2, 4.3): routing of conversations to workspaces, first ODD binding with
 * one-time naming, the one-time session identity fallback and conversation moves.
 *
 * Every function is Pi-independent. Decisions are returned as explicit actions so the Pi
 * integration layer performs the runtime work itself.
 */

export type { BindOddAction, BindOddInput, BindOddResult } from "./bind.ts";
export { bindOdd } from "./bind.ts";
export type {
  SessionIdentityApi,
  SessionIdentityInput,
  SessionIdentityResult,
} from "./identity.ts";
export { deriveSessionTitle, sessionIdentity } from "./identity.ts";
export type {
  MoveConversationInput,
  MoveConversationResult,
  StaleContextInput,
  StaleContextNotice,
} from "./move.ts";
export { moveConversation, staleContextNotice } from "./move.ts";
export type {
  SessionRecoveryTarget,
  SessionRoute,
  SessionRouteAction,
  SessionRouteInput,
} from "./route.ts";
export { routeSession } from "./route.ts";
