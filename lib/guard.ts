/**
 * Primary-checkout write guard (PRD 4.1).
 *
 * The guard is argument-free by design: it never inspects or rewrites tool arguments, because a
 * path inside a workspace can still be a symlink or an absolute reference to the primary
 * checkout. Instead it refuses the whole write-capable call while the session is not a bound
 * workspace writer.
 *
 * The primary checkout is refused for one structural reason only: it has the principal branch
 * checked out, so a write there would land straight on `main`. The refusal offers the two ways
 * out, another branch or a worktree, and no write anywhere requires an ODD: writing an ODD is one
 * way to get a worktree, not a precondition for editing a file.
 *
 * It is the backstop for a route that failed before the session was bound, and it stays in force
 * in every routing failure path.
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

/** Refusal for a write in the primary checkout, which has the principal branch checked out. */
export function primaryCheckoutReason(branch: string): string {
  return (
    `pi-workspaces blocked this write: cannot work directly on ${branch} — the primary checkout ` +
    `has ${branch} checked out. Switch to another branch, or work in a worktree (write an ODD at ` +
    "odd/tasks/<feature>.md to get one). Read-only tools remain available."
  );
}

/** Refusal when the branch of the primary checkout could not be read: unknown fails closed. */
export const UNKNOWN_PRIMARY_BRANCH_REASON =
  "pi-workspaces blocked this write: the branch checked out in the primary checkout could not be read, so writes stay blocked there. Run /workspace-status, switch to another branch or work in a worktree. Read-only tools remain available.";

/** Why the primary checkout may not host a write or a delegation, or null when its branch allows it. */
export function primaryBranchRefusal(
  primaryBranch: string | null | undefined,
  principalBranch: string | null | undefined,
): string | null {
  const current = primaryBranch ?? null;
  const principal = principalBranch ?? null;
  if (current === null || principal === null) return UNKNOWN_PRIMARY_BRANCH_REASON;
  return current === principal ? primaryCheckoutReason(current) : null;
}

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
  /** Branch checked out in the primary checkout; null when it could not be read. */
  primaryBranch?: string | null;
  /** Branch this repository treats as principal, without a remote prefix. */
  principalBranch?: string | null;
}

/**
 * Decide whether one tool call must be blocked. Returns null when the call may run.
 * `event.input` is never read or modified here.
 */
export function evaluateWriteGuard(input: WriteGuardInput): PiToolCallResult | null {
  if (!input.enabled) return null;
  if (!isWriteCapableTool(input.toolName)) return null;

  switch (input.binding.kind) {
    case "primary": {
      const refusal = primaryBranchRefusal(input.primaryBranch, input.principalBranch);
      return refusal === null ? null : { block: true, reason: refusal };
    }
    case "missing":
      return { block: true, reason: MISSING_WORKSPACE_REASON };
    case "managed":
      return input.hasLease
        ? null
        : {
            block: true,
            reason:
              "pi-workspaces blocked this write: the managed workspace has no writer lease held by this session (another writer may own it). Run /workspace-status to see who holds it, then take the workspace over from /workspace or create a separate workspace by writing an ODD under odd/tasks/.",
          };
    case "unmanaged":
    case "unavailable":
      // No protected checkout was identified; the session was told writes are unisolated.
      return null;
  }
}
