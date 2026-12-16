/**
 * Primary-checkout write guard (PRD 4.1).
 *
 * The guard only governs paths inside this repository's primary checkout and its worktrees: a
 * write whose target path(s) resolve outside them (for example a /tmp note) is allowed. It reads
 * only path-like fields to decide that scope and never rewrites tool arguments; symlinks and
 * relative paths are resolved first so a foreign path cannot smuggle a write back into the
 * primary checkout. Calls with no readable target path fail closed.
 *
 * The primary checkout is refused for one structural reason only: it has the principal branch
 * checked out, so a write there would land straight on `main`. The refusal offers the two ways
 * out, another branch or a worktree, and no write anywhere requires an ODD: writing an ODD is one
 * way to get a worktree, not a precondition for editing a file.
 *
 * It is the backstop for a route that failed before the session was bound, and it stays in force
 * in every routing failure path.
 */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
    `pi-workspaces blocked this write: the primary checkout has '${branch}' checked out, so a ` +
    `write here would commit to '${branch}'. Write an ODD at odd/tasks/<feature>.md (that creates ` +
    "its worktree) or switch the primary checkout to another branch. Nothing was written; read-only tools keep working."
  );
}

/** Refusal when the branch of the primary checkout could not be read: unknown fails closed. */
export const UNKNOWN_PRIMARY_BRANCH_REASON =
  "pi-workspaces blocked this write: the branch checked out in the primary checkout could not be read, so writes stay blocked there. Run /workspace-status, switch the primary checkout to another branch, or write an ODD at odd/tasks/<feature>.md (that creates its worktree). Nothing was written; read-only tools keep working.";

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
  "pi-workspaces blocked this write: the workspace recorded for this conversation is missing, so writes stay disabled to avoid recording work in the wrong checkout. Run /workspace-status for the recorded state, then restore the workspace from /workspace (or run git worktree add for its branch), or write an ODD under odd/tasks/ to get a workspace. Nothing was written; read-only tools keep working.";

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
  /** Tool call input, used to exempt targets outside this repository's checkout and worktrees. */
  toolInput?: unknown;
  /** Session cwd for relative tool paths. */
  cwd?: string;
  /** Repository checkout/worktree roots that stay guarded; targets outside every root pass. */
  protectedPaths?: readonly string[];
}

/** Resolve an absolute path through the realpath of its existing parent (a new file has none). */
function canonicalizeAbsolute(absolute: string): string {
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.push(basename(current));
      current = parent;
    }
  }
}

function targetInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Path-like fields a write-family call may carry; null when the target cannot be read. */
function writeTargets(toolInput: unknown): string[] | null {
  if (!record(toolInput)) return null;
  const targets: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim() !== "") targets.push(value.trim());
  };
  for (const key of [
    "path",
    "file_path",
    "filePath",
    "target_file",
    "file",
    "filename",
    "notebook_path",
  ]) {
    add(toolInput[key]);
  }
  for (const key of ["paths", "files"]) {
    const list = toolInput[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (record(item)) add(item.path), add(item.file_path);
      else add(item);
    }
  }
  for (const key of ["edits", "changes"]) {
    const list = toolInput[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) if (record(item)) add(item.path), add(item.file_path);
  }
  return targets.length === 0 ? null : [...new Set(targets)];
}

/**
 * True when the call's target paths are all outside the repository's checkout and worktrees.
 * Unknown targets (for example a raw patch body) return false so the guard fails closed.
 */
function targetsOutsideRepository(input: WriteGuardInput): boolean {
  if (input.toolInput === undefined) return false;
  const roots = input.protectedPaths ?? [];
  if (roots.length === 0) return false;
  const targets = writeTargets(input.toolInput);
  if (targets === null) return false;
  const cwd = input.cwd ?? process.cwd();
  const canonicalRoots = roots.map((root) => canonicalizeAbsolute(root));
  return targets.every((target) => {
    const absolute = canonicalizeAbsolute(isAbsolute(target) ? target : resolve(cwd, target));
    return canonicalRoots.every((root) => !targetInside(root, absolute));
  });
}

/**
 * Decide whether one tool call must be blocked. Returns null when the call may run.
 * `event.input` is never read or modified here.
 */
export function evaluateWriteGuard(input: WriteGuardInput): PiToolCallResult | null {
  if (!input.enabled) return null;
  if (!isWriteCapableTool(input.toolName)) return null;
  // Writes whose targets resolve outside this repository's checkout and worktrees are not this
  // guard's business (for example /tmp notes); symlinks are resolved first so a foreign path
  // cannot smuggle a write back into the primary checkout.
  if (targetsOutsideRepository(input)) return null;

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
              "pi-workspaces blocked this write: this session holds no writer lease for the managed workspace (another writer may own it). Run /workspace-status to see who holds it, then take the workspace over from /workspace or write an ODD under odd/tasks/ to get a separate workspace. Nothing was written; read-only tools keep working.",
          };
    case "unmanaged":
    case "unavailable":
      // No protected checkout was identified; the session was told writes are unisolated.
      return null;
  }
}
