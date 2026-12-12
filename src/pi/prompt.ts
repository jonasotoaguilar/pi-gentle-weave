/**
 * Additive, idempotent system-prompt injection (PRD section 11).
 *
 * The upstream prompt is never edited on disk. On `before_agent_start` the stable orchestrator
 * block is composed into the prompt at a deterministic anchor, and only when the delegation
 * adapter is present and its advertised capabilities actually prove isolation. Composition
 * already emits a versioned marker line, so re-composition is a no-op.
 */

import type { DelegationAdapter } from "../core/adapter/index.ts";
import { advertiseIsolation } from "../core/adapter/index.ts";
import type { WorkspaceConfig } from "../core/config.ts";
import { composeSystemPrompt } from "../core/prompt/index.ts";
import type { SessionBinding } from "./runtime.ts";

export interface InjectionInput {
  enabled: boolean;
  config: WorkspaceConfig;
  adapter: DelegationAdapter;
  binding: SessionBinding;
  /** The session must hold the writer lease before isolation may be advertised. */
  hasLease?: boolean;
  systemPrompt: string;
}

/**
 * Return the prompt with the orchestrator block, or null when nothing may be injected.
 * Returning null leaves the chained prompt untouched for this turn.
 */
export function orchestratorInjection(input: InjectionInput): string | null {
  if (!input.enabled) return null;
  if (input.binding.kind !== "managed") return null;
  if (input.hasLease === false) return null;
  if (!input.adapter.discovery.present) return null;
  if (!advertiseIsolation(input.adapter.discovery.capabilities)) return null;

  const composed = composeSystemPrompt(input.systemPrompt, "orchestrator", {
    disabled: !input.config.enabled,
  });
  return composed.inserted ? composed.prompt : null;
}
