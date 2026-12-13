/**
 * Primary-checkout write guard (PRD 4.1).
 *
 * The guard is argument-free by design: it never inspects or rewrites tool arguments, because a
 * path inside a workspace can still be a symlink or an absolute reference to the primary
 * checkout. Instead it refuses the whole write-capable call while the session is not a bound
 * workspace writer, and names the next step: in the primary checkout, create the ODD first
 * (`odd/tasks/<feature>.md`); writing it creates the workspace and moves the session there.
 * It is the backstop for a route that
 * failed before the session was bound, and it stays in force in every routing failure path.
 */

import type { PiToolCallResult } from "./api.ts";
import type { SessionBinding } from "./runtime.ts";

/**
 * Built-in write-family tool names (Pi `edit`, `write`, plus patch-like tools).
 * `bash` is deliberately absent: the parent plugin's bash protection belongs to the ODD
 * route / adoption by effect, not to this argument-free guard, so the guard never blocks it.
 */
export const BUILTIN_WRITE_TOOLS: readonly string[] = [
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "notebook_edit",
  "str_replace",
];

/** Prefixes of write-family tool names (`write_file`, `edit_file`, `patch_file`, ...). */
const WRITE_FAMILY_PREFIXES: readonly string[] = ["write", "edit", "patch"];

export const PRIMARY_CHECKOUT_REASON =
  "pi-workspaces blocked this write in the primary checkout: create the ODD first at odd/tasks/<feature>.md: writing it creates the workspace and moves this session there. Read-only tools remain available.";

export const MISSING_WORKSPACE_REASON =
  "pi-workspaces blocked this write: the workspace recorded for this conversation is missing, so writes stay disabled to avoid recording work in the wrong checkout. Run /workspace-status for the recorded state, then open /workspace to restore it.";

/** Whether a tool can modify files and therefore needs a bound, leased workspace. */
export function isWriteCapableTool(toolName: string): boolean {
  const name = toolName.trim().toLowerCase();
  if (name === "") return false;
  if (BUILTIN_WRITE_TOOLS.includes(name)) return true;
  return WRITE_FAMILY_PREFIXES.some(
    (prefix) => name === prefix || name.startsWith(`${prefix}_`) || name.startsWith(`${prefix}.`),
  );
}

export interface WriteGuardInput {
  enabled: boolean;
  toolName: string;
  binding: SessionBinding;
  hasLease: boolean;
}

/**
 * Decide whether one tool call must be blocked. Returns null when the call may run.
 * `event.input` is never read or modified here.
 */
export function evaluateWriteGuard(input: WriteGuardInput): PiToolCallResult | null {
  if (!input.enabled) return null;
  if (!isWriteCapableTool(input.toolName)) return null;

  switch (input.binding.kind) {
    case "primary":
      return { block: true, reason: PRIMARY_CHECKOUT_REASON };
    case "missing":
      return { block: true, reason: MISSING_WORKSPACE_REASON };
    case "managed":
      return input.hasLease
        ? null
        : {
            block: true,
            reason:
              "pi-workspaces blocked this write: the managed workspace has no writer lease held by this session (another writer may own it). Run /workspace-status to see who holds it, then take the workspace over from /workspace or create a separate one with N.",
          };
    case "unmanaged":
    case "unavailable":
      // No protected checkout was identified; the session was told writes are unisolated.
      return null;
  }
}
