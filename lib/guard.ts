/**
 * Primary-checkout write guard (PRD 4.1).
 *
 * For a primary binding the guard protects only the primary checkout itself: a write inside any
 * other worktree passes even while the primary checkout is on the principal branch. Other
 * bindings keep governing every root in `protectedPaths`. A write whose target path(s) resolve
 * outside the guarded roots (for example a /tmp note) is allowed. It reads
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
import {
  bashBranchSwitchTargets,
  bashCheckoutRestoreTargets,
  bashWriteTargets,
} from "./bash-writes.ts";
import type { SessionBinding } from "./runtime.ts";

/**
 * Built-in write-family tool names (Pi `edit`, `write`, plus patch-like tools).
 * `bash` is intentionally not in this name list: its writes are decided separately by the
 * conservative command analyzer in `bash-writes.ts`, so reads and unknown CLIs pass.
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
  return `Blocked: the primary checkout has '${branch}' checked out. Write an ODD at odd/tasks/<feature>.md for a worktree, or switch branches (if no other session owns it).`;
}

/** Refusal when the branch of the primary checkout could not be read: unknown fails closed. */
export const UNKNOWN_PRIMARY_BRANCH_REASON =
  "Blocked: the primary checkout branch could not be read; writes to the primary checkout stay off. Work in a worktree.";

/**
 * Refusal for a primary-checkout write or branch switch when another live session owns the
 * primary-checkout claim: the worktree is the only way out, because moving the shared checkout
 * would collide with its owner. Deliberately never offers a branch switch.
 */
export const PRIMARY_CLAIM_WORKTREE_ONLY_REASON =
  "Blocked: another Pi session owns the primary checkout. Write an ODD at odd/tasks/<feature>.md for a worktree.";

/**
 * Who currently holds the primary-checkout claim, as the guard needs it: the holding session,
 * or null when unclaimed, and whether the current session is that holder (its attempted claim
 * was just granted).
 */
export interface PrimaryClaimGuard {
  holderSessionId: string | null;
  ownedByCurrentSession: boolean;
}

/**
 * Resolve the primary-checkout claim for this call, returning the worktree-only block when a
 * live other session holds it and null otherwise (no holder, this session holds it, or no claim
 * context). Callers invoke it only for a primary write/branch action whose target scope and
 * ignored-target exemption have already been resolved, so exempt calls never claim.
 */
function primaryClaimBlock(input: WriteGuardInput): PiToolCallResult | null {
  if (input.resolvePrimaryClaim === undefined) return null;
  const claim = input.resolvePrimaryClaim();
  if (claim === null || claim.holderSessionId === null || claim.ownedByCurrentSession) return null;
  return { block: true, reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON };
}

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

/**
 * Kept for callers that name the missing-workspace situation. The guard no longer blocks on a
 * missing workspace: the write route restores or recreates the workspace on demand instead.
 */
export const MISSING_WORKSPACE_REASON =
  "The recorded workspace is missing; it is restored or recreated automatically when you write.";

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
  /**
   * Primary checkout root to protect even under a `missing` binding: a missing recorded
   * workspace never blocks writes into that workspace itself, but the primary checkout on its
   * principal branch stays refused. Absent (the usual unit-test shape) keeps `missing` allowed.
   */
  primaryPath?: string | null;
  /** Branch this repository treats as principal, without a remote prefix. */
  principalBranch?: string | null;
  /** Tool call input, used to exempt targets outside this repository's checkout and worktrees. */
  toolInput?: unknown;
  /** Session cwd for relative tool paths. */
  cwd?: string;
  /** Repository checkout/worktree roots that stay guarded; targets outside every root pass. */
  protectedPaths?: readonly string[];
  /**
   * Canonical absolute target paths proven gitignored in their checkout. When every target of the
   * call is in this list, the primary principal-branch refusal does not apply: an ignored path is
   * never versioned, so writing it cannot commit to the principal branch.
   */
  ignoredTargets?: readonly string[];
  /**
   * Resolve (and, in the extension, atomically attempt) the primary-checkout claim for a
   * primary-checkout write or branch action. Absent keeps the pre-claim behavior exactly: the
   * principal branch refuses, every other branch allows. When supplied it is called at most
   * once, only after target scope and the ignored-target exemption are resolved.
   */
  resolvePrimaryClaim?: () => PrimaryClaimGuard | null;
  /**
   * Read the existing primary-checkout claim without acquiring it. Used for blocked restore-only
   * commands on the principal branch so a refused restore neither creates nor steals a claim,
   * while a live other owner still yields the worktree-only refusal.
   */
  peekPrimaryClaim?: () => PrimaryClaimGuard | null;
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

/** Canonical absolute target paths of a write-family call, or null when they cannot be read. */
export function writeTargetPaths(toolInput: unknown, cwd: string): string[] | null {
  const targets = writeTargets(toolInput);
  if (targets === null) return null;
  return [
    ...new Set(
      targets.map((target) =>
        canonicalizeAbsolute(isAbsolute(target) ? target : resolve(cwd, target)),
      ),
    ),
  ];
}

export interface GitIgnoredTargetsInput {
  toolInput: unknown;
  cwd: string;
  /** Repository checkout/worktree roots that own the targets. */
  roots: readonly string[];
  /** Whether `path` (relative to `root`) is ignored by that checkout's Git rules. */
  isIgnored(root: string, path: string): Promise<boolean>;
  /** Precomputed canonical targets (bash commands); omitted for path-based write tools. */
  targets?: readonly string[];
}

/**
 * Canonical target paths of the call when every target lies inside a root and is gitignored by it;
 * an empty list when any target is unreadable, outside the roots or not ignored, so the guard keeps
 * failing closed.
 */
export async function gitIgnoredTargets(input: GitIgnoredTargetsInput): Promise<string[]> {
  const targets =
    input.targets !== undefined
      ? input.targets.map((target) => canonicalizeAbsolute(target))
      : writeTargetPaths(input.toolInput, input.cwd);
  if (targets === null || targets.length === 0 || input.roots.length === 0) return [];
  const roots = input.roots.map((root) => ({
    root,
    canonical: canonicalizeAbsolute(root),
  }));
  const ignored: string[] = [];
  for (const target of targets) {
    const match = roots.find((entry) => targetInside(entry.canonical, target));
    if (match === undefined || match.canonical === target) return [];
    const relativePath = relative(match.canonical, target).split(sep).join("/");
    if (relativePath === "" || !(await input.isIgnored(match.root, relativePath))) return [];
    ignored.push(target);
  }
  return ignored;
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
 * Roots a primary binding actually guards: only the primary checkout itself, never another
 * registered worktree that the caller also listed in `protectedPaths`.
 */
function primaryGuardRoots(input: WriteGuardInput): string[] | null {
  if (input.binding.kind === "primary") return [input.binding.primaryPath];
  if (input.binding.kind === "missing" && input.primaryPath) return [input.primaryPath];
  return null;
}

/**
 * True when the call's target paths are all outside the guarded roots. Unknown targets (for
 * example a raw patch body) return false so the guard fails closed.
 */
function targetsOutsideRepository(input: WriteGuardInput): boolean {
  if (input.toolInput === undefined) return false;
  const roots = primaryGuardRoots(input) ?? input.protectedPaths ?? [];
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

const MANAGED_NO_LEASE_REASON =
  "Blocked: this session holds no writer lease for the workspace; another session may own it. Try again once it finishes, or work in a worktree.";

function bashCommand(toolInput: unknown): string | null {
  if (!record(toolInput)) return null;
  return typeof toolInput.command === "string" ? toolInput.command : null;
}

/** Roots a binding protects when the caller did not list every workspace root. */
function bindingRoots(binding: SessionBinding): string[] {
  switch (binding.kind) {
    case "primary":
      return [binding.primaryPath];
    case "managed":
      return [binding.workspace.path];
    case "missing":
      return binding.path === null ? [] : [binding.path];
    case "unmanaged":
    case "unavailable":
      return [];
  }
}

/**
 * Bash writes use the same refusal decisions as write tools, but only when the analyzer can point
 * at a write inside a protected checkout. Read-only commands, unknown CLIs and writes outside the
 * protected roots pass without any block.
 */
function evaluateBashWriteGuard(input: WriteGuardInput): PiToolCallResult | null {
  // Fast path: bindings that allow every write never need command analysis.
  switch (input.binding.kind) {
    case "primary": {
      const current = input.primaryBranch ?? null;
      const principal = input.principalBranch ?? null;
      // With a claim resolver the fast path must not skip analysis: on a non-principal branch a
      // write into the primary checkout still has to be refused to a non-owner. Commands with no
      // primary write or branch switch return null below without ever resolving the claim.
      if (
        current !== null &&
        principal !== null &&
        current !== principal &&
        input.resolvePrimaryClaim === undefined
      )
        return null;
      break;
    }
    case "managed":
      if (input.hasLease) return null;
      break;
    case "unmanaged":
    case "unavailable":
      return null;
    case "missing":
      // A missing recorded workspace never blocks writes into itself (the ODD route restores
      // it on demand), but with a primary root supplied the analysis below still refuses a
      // bash write into the primary checkout on its principal branch. Without one, missing
      // stays allowed exactly as before.
      if (!input.primaryPath) return null;
      break;
  }
  const command = bashCommand(input.toolInput);
  if (command === null || command.trim() === "") return null;
  const targets = bashWriteTargets(command, input.cwd ?? process.cwd());
  const roots = (
    primaryGuardRoots(input) ??
    (input.protectedPaths !== undefined && input.protectedPaths.length > 0
      ? input.protectedPaths
      : bindingRoots(input.binding))
  ).map((root) => canonicalizeAbsolute(root));
  if (roots.length === 0) return null;
  const canonicalTargets = targets.map((target) => canonicalizeAbsolute(target));
  const missingRoots =
    input.binding.kind === "missing" && input.binding.path
      ? [canonicalizeAbsolute(input.binding.path)]
      : [];
  const insideProtected = canonicalTargets.some(
    (target) =>
      roots.some((root) => targetInside(root, target)) &&
      !missingRoots.some((root) => targetInside(root, target)),
  );
  // A branch switch in the primary checkout is a primary action even when the analyzer records
  // no file target for it (`git switch -c`, `git checkout -b`): with a claim resolver it is
  // judged by the claim below instead of slipping past a write-only analysis.
  const switchTargets =
    input.binding.kind === "primary" && input.resolvePrimaryClaim !== undefined
      ? bashBranchSwitchTargets(command, input.cwd ?? process.cwd()).map((target) =>
          canonicalizeAbsolute(target),
        )
      : [];
  const switchInPrimary = switchTargets.some((target) =>
    roots.some((root) => targetInside(root, target)),
  );
  if (!insideProtected && !switchInPrimary) return null;
  const current = input.primaryBranch ?? null;
  const principal = input.principalBranch ?? null;
  if (
    (input.binding.kind === "primary" || input.binding.kind === "missing") &&
    current !== null &&
    principal !== null &&
    current === principal
  ) {
    const ignored = input.ignoredTargets ?? [];
    if (ignored.length > 0) {
      const ignoredSet = new Set(ignored.map((target) => canonicalizeAbsolute(target)));
      // The exemption covers writes only: a command that also switches the primary branch is
      // never exempted as a whole, and an exempt write never resolves (claims) anything.
      if (
        !switchInPrimary &&
        canonicalTargets.length > 0 &&
        canonicalTargets.every((target) => ignoredSet.has(target))
      )
        return null;
    }
  }
  // A `git checkout <ref> -- <path>` restore is a path write, never a branch switch: on the
  // principal branch it keeps the principal refusal without resolving the claim, so restoring
  // paths neither claims the checkout nor slips through as the owner's switch out of main.
  // The exemption is narrow: every write target of the command must be such a restore base.
  if (
    input.binding.kind === "primary" &&
    current !== null &&
    principal !== null &&
    current === principal &&
    !switchInPrimary &&
    canonicalTargets.length > 0
  ) {
    const restoreSet = new Set(
      bashCheckoutRestoreTargets(command, input.cwd ?? process.cwd()).map((target) =>
        canonicalizeAbsolute(target),
      ),
    );
    if (restoreSet.size > 0 && canonicalTargets.every((target) => restoreSet.has(target))) {
      const peek = input.peekPrimaryClaim?.() ?? null;
      if (peek !== null && peek.holderSessionId !== null && !peek.ownedByCurrentSession) {
        return { block: true, reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON };
      }
      const refusal = primaryBranchRefusal(input.primaryBranch, input.principalBranch);
      if (refusal !== null) return { block: true, reason: refusal };
    }
  }
  // The claim resolves once, only after scope and the ignored exemption above are settled. A
  // live other holder refuses every primary write/switch worktree-only; without a resolver, or
  // for the owner/no holder, the decisions below are exactly the pre-claim ones.
  let claim: PrimaryClaimGuard | null = null;
  if (input.binding.kind === "primary" && input.resolvePrimaryClaim !== undefined) {
    claim = input.resolvePrimaryClaim();
    if (claim !== null && claim.holderSessionId !== null && !claim.ownedByCurrentSession) {
      return { block: true, reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON };
    }
  }
  if (switchInPrimary) {
    // The owner's switch is the documented way out of the principal branch: targets the switch
    // itself records (a forced switch names its checkout root) never block it. Any further
    // writes in the same command keep the normal decisions below.
    const switchSet = new Set(switchTargets);
    const rest = canonicalTargets.filter((target) => !switchSet.has(target));
    if (rest.length === 0) return null;
    if (current !== null && principal !== null && current === principal) {
      const ignored = input.ignoredTargets ?? [];
      if (ignored.length > 0) {
        const ignoredSet = new Set(ignored.map((target) => canonicalizeAbsolute(target)));
        if (rest.every((target) => ignoredSet.has(target))) return null;
      }
    }
  }
  // Only primary, managed and (with a primary root) missing reach here with a blockable
  // decision left: the fast path above already allowed missing without a primary root,
  // unmanaged and unavailable bindings, and every exempt primary command.
  switch (input.binding.kind) {
    case "primary":
    case "missing": {
      const refusal = primaryBranchRefusal(input.primaryBranch, input.principalBranch);
      return refusal === null ? null : { block: true, reason: refusal };
    }
    case "managed":
      return input.hasLease ? null : { block: true, reason: MANAGED_NO_LEASE_REASON };
  }
  return null;
}

/**
 * Decide whether one tool call must be blocked. Returns null when the call may run.
 * `event.input` is never read or modified here.
 */
export function evaluateWriteGuard(input: WriteGuardInput): PiToolCallResult | null {
  if (!input.enabled) return null;
  if (input.toolName === "bash") return evaluateBashWriteGuard(input);
  if (!isWriteCapableTool(input.toolName)) return null;
  // Writes whose targets resolve outside this repository's checkout and worktrees are not this
  // guard's business (for example /tmp notes); symlinks are resolved first so a foreign path
  // cannot smuggle a write back into the primary checkout.
  if (targetsOutsideRepository(input)) return null;

  switch (input.binding.kind) {
    case "primary": {
      // The ignored-target exemption applies only when the branch is known to be the principal
      // one; an unreadable branch keeps failing closed for every target. It resolves before the
      // claim, so an exempt write neither claims the checkout nor is blocked by its owner.
      const current = input.primaryBranch ?? null;
      const principal = input.principalBranch ?? null;
      if (current !== null && principal !== null && current === principal) {
        const targets = writeTargetPaths(input.toolInput, input.cwd ?? process.cwd());
        const ignored = input.ignoredTargets ?? [];
        if (targets !== null && ignored.length > 0) {
          const ignoredSet = new Set(ignored.map((target) => canonicalizeAbsolute(target)));
          if (targets.every((target) => ignoredSet.has(target))) return null;
        }
      }
      // A live other holder refuses with the worktree-only reason on every branch; the owner
      // (and the no-claim-context cases) keep the refusal decisions below unchanged.
      const claimBlock = primaryClaimBlock(input);
      if (claimBlock !== null) return claimBlock;
      const refusal = primaryBranchRefusal(input.primaryBranch, input.principalBranch);
      return refusal === null ? null : { block: true, reason: refusal };
    }
    case "missing": {
      // No primary root supplied: a missing recorded workspace never blocks. With one, only a
      // target inside the primary checkout (and not inside the recorded missing workspace
      // itself) gets the primary refusal; unreadable targets stay allowed here because they
      // cannot be shown to land in the primary checkout.
      if (!input.primaryPath) return null;
      const refusal = primaryBranchRefusal(input.primaryBranch, input.principalBranch);
      if (refusal === null) return null;
      const targets = writeTargetPaths(input.toolInput, input.cwd ?? process.cwd());
      if (targets === null) return null;
      const primaryRoot = canonicalizeAbsolute(input.primaryPath);
      const missingRoot =
        input.binding.path === null ? null : canonicalizeAbsolute(input.binding.path);
      const primaryTargets = targets.filter(
        (target) =>
          targetInside(primaryRoot, target) &&
          (missingRoot === null || !targetInside(missingRoot, target)),
      );
      if (primaryTargets.length === 0) return null;
      const current = input.primaryBranch ?? null;
      const principal = input.principalBranch ?? null;
      if (current !== null && principal !== null && current === principal) {
        const ignored = input.ignoredTargets ?? [];
        if (ignored.length > 0) {
          const ignoredSet = new Set(ignored.map((target) => canonicalizeAbsolute(target)));
          if (primaryTargets.every((target) => ignoredSet.has(target))) return null;
        }
      }
      return { block: true, reason: refusal };
    }
    case "managed":
      return input.hasLease ? null : { block: true, reason: MANAGED_NO_LEASE_REASON };
    case "unmanaged":
    case "unavailable":
      // No protected checkout was identified; the session was told writes are unisolated.
      return null;
  }
}
