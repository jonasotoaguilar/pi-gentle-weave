/**
 * Additive, idempotent system-prompt injection (PRD section 11, I12).
 *
 * The upstream prompt is never edited on disk. On `before_agent_start` the stable
 * orchestrator block is composed into the prompt at a deterministic anchor, and only
 * when the session is managed, holds the writer lease, and its advertised capabilities
 * actually prove isolation. Composition already emits a versioned marker line, so
 * re-composition is a no-op. A degraded session (no Gentle Shell) instead receives the
 * shortened degraded block, appended under its own marker: it advertises no isolation,
 * so neither the lease nor the adapter gates it — only `enabled` and the managed
 * binding do, exactly as for the full block.
 */

import type { DelegationAdapter } from "./adapter/index.ts";
import { advertiseIsolation } from "./adapter/index.ts";
import type { WorkspaceConfig } from "./config.ts";
import { ORCHESTRATOR_DEGRADED_BLOCK } from "./prompt/blocks.ts";
import { ANCHORS_V1, composeSystemPrompt } from "./prompt/index.ts";
import type { SessionBinding } from "./runtime.ts";

export { ORCHESTRATOR_DEGRADED_BLOCK } from "./prompt/blocks.ts";

const DEGRADED_MARKER = `<!-- pi-workspaces:${ANCHORS_V1.version}:orchestrator-degraded -->`;
const ORCHESTRATOR_MARKER = `<!-- pi-workspaces:${ANCHORS_V1.version}:orchestrator -->`;

export interface InjectionInput {
  enabled: boolean;
  config: WorkspaceConfig;
  adapter: DelegationAdapter;
  binding: SessionBinding;
  /** The session must hold the writer lease before isolation may be advertised. */
  hasLease?: boolean;
  /**
   * The session is degraded (Gentle Shell unavailable): inject the shortened section
   * saying writes are unavailable instead of the full orchestrator block.
   */
  degraded?: boolean;
  systemPrompt: string;
}

/**
 * Return the prompt with the orchestrator block, or null when nothing may be injected.
 * Returning null leaves the chained prompt untouched for this turn.
 */
export function orchestratorInjection(input: InjectionInput): string | null {
  if (!input.enabled) return null;
  if (!input.config.enabled) return null;
  if (input.binding.kind !== "managed") return null;
  if (hasMarkerLine(input.systemPrompt, DEGRADED_MARKER)) return null;

  if (input.degraded === true) {
    if (hasMarkerLine(input.systemPrompt, ORCHESTRATOR_MARKER)) return null;
    return appendSection(input.systemPrompt, DEGRADED_MARKER, ORCHESTRATOR_DEGRADED_BLOCK);
  }

  if (input.hasLease === false) return null;
  if (!input.adapter.discovery.present) return null;
  if (!advertiseIsolation(input.adapter.discovery.capabilities)) return null;

  const composed = composeSystemPrompt(input.systemPrompt, "orchestrator", {
    disabled: !input.config.enabled,
  });
  return composed.inserted ? composed.prompt : null;
}

function hasMarkerLine(text: string, marker: string): boolean {
  return text.split("\n").some((line) => line.trim() === marker);
}

/** Append a marker-headed section at the end of the prompt, preserving every original byte. */
function appendSection(basePrompt: string, marker: string, block: string): string {
  const lead =
    basePrompt === "" || basePrompt.endsWith("\n\n")
      ? ""
      : basePrompt.endsWith("\n")
        ? "\n"
        : "\n\n";
  return `${basePrompt}${lead}${marker}\n\n${block}`;
}
