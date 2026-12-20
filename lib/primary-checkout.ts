/**
 * Primary-checkout lifecycle (S3/S4): returning the shared checkout to its principal branch.
 *
 * A claim owner that ends or leaves the primary checkout releases its claim and the checkout is
 * switched back with a normal `git switch <principal>` — never forced. When uncommitted changes
 * or a conflict reject that switch, the branch stays checked out and the caller surfaces the
 * returned notice instead. Stale claims are reconciled conservatively on session start/resume:
 * a dead owner's claim is released (and its leftover branch switched back when possible), the
 * resumed session's own claim is released once the human has already returned the checkout to
 * the principal branch, and a live other session's claim is never touched.
 */

import { type PrimaryBranchFacts, primaryBranchFacts } from "./git/branch-state.ts";
import type { DefaultBranchConfig } from "./git/default-branch.ts";
import { runGit } from "./git/runner.ts";
import {
  getPrimaryClaim,
  isOwnerAlive,
  type PrimaryClaimOptions,
  releasePrimaryClaim,
} from "./registry/index.ts";
import type { RepositoryId, SessionId } from "./types.ts";

export interface PrimaryCheckoutSettlementInput {
  repositoryId: RepositoryId;
  /** Primary checkout root whose branch may be switched back. */
  primaryPath: string;
  /** Session on whose behalf the settlement runs (the claim owner, or the resumed session). */
  sessionId: SessionId;
  /** Registry database holding the claims. Defaults to the state directory. */
  dbPath?: string;
  /** Workspace configuration deciding the principal branch; absent resolves the default chain. */
  config?: DefaultBranchConfig | string | null;
}

/** What a settlement did, for the caller to surface (a failed return switch becomes a notice). */
export interface PrimaryCheckoutSettlement {
  /** Whether a primary-checkout claim was actually released. */
  releasedClaim: boolean;
  /** Whether the checkout was switched back to the principal branch by this settlement. */
  switchedToPrincipal: boolean;
  /** Branch checked out after the settlement, or null when it could not be read. */
  branch: string | null;
  /** Resolved principal branch, or null when it could not be resolved. */
  principalBranch: string | null;
  /** User-facing notice when the checkout stayed on a non-principal branch; null otherwise. */
  notice: string | null;
}

function claimOptions(input: PrimaryCheckoutSettlementInput): PrimaryClaimOptions {
  return input.dbPath === undefined ? {} : { dbPath: input.dbPath };
}

/** The notice for a checkout that could not be returned to its principal branch. */
function primaryReturnNotice(branch: string, principalBranch: string | null): string {
  const reason =
    principalBranch === null
      ? "because it could not switch back to the principal branch"
      : `because it could not switch back to '${principalBranch}'`;
  return (
    `pi-workspaces: the primary checkout stayed on '${branch}' ${reason}. ` +
    "Commit or stash the uncommitted changes there, then switch back manually."
  );
}

interface ReturnAttempt {
  switchedToPrincipal: boolean;
  branch: string | null;
  principalBranch: string | null;
  notice: string | null;
}

/**
 * Try the normal (never forced) return to the principal branch. Already on the principal branch
 * needs no switch. A detached HEAD (`primaryBranch === null` with a resolved principal) is
 * returned with the same normal `git switch <principal>`; when that switch is rejected the
 * checkout stays put and the notice says so. An unresolvable principal cannot attempt a switch
 * at all, so the checkout keeps its state and the notice reports that no return was possible.
 */
async function returnToPrincipal(input: PrimaryCheckoutSettlementInput): Promise<ReturnAttempt> {
  const facts: PrimaryBranchFacts = await primaryBranchFacts(
    input.primaryPath,
    input.config ?? undefined,
  );
  const { primaryBranch, principalBranch } = facts;
  if (primaryBranch !== null && principalBranch !== null && primaryBranch === principalBranch) {
    return { switchedToPrincipal: false, branch: primaryBranch, principalBranch, notice: null };
  }
  if (principalBranch === null) {
    const branch = primaryBranch ?? "detached HEAD";
    return {
      switchedToPrincipal: false,
      branch: primaryBranch,
      principalBranch,
      notice: primaryReturnNotice(branch, null),
    };
  }
  const result = await runGit(input.primaryPath, ["switch", principalBranch], {
    allowFailure: true,
  });
  if (result.code === 0) {
    const after = await primaryBranchFacts(input.primaryPath, input.config ?? undefined);
    if (after.primaryBranch === principalBranch) {
      return {
        switchedToPrincipal: true,
        branch: principalBranch,
        principalBranch,
        notice: null,
      };
    }
  }
  const after = await primaryBranchFacts(input.primaryPath, input.config ?? undefined);
  const branch = after.primaryBranch ?? primaryBranch ?? "detached HEAD";
  return {
    switchedToPrincipal: false,
    branch: after.primaryBranch,
    principalBranch,
    notice: primaryReturnNotice(branch, principalBranch),
  };
}

function settlement(input: {
  releasedClaim: boolean;
  attempt: ReturnAttempt | null;
  facts?: PrimaryBranchFacts | null;
}): PrimaryCheckoutSettlement {
  return {
    releasedClaim: input.releasedClaim,
    switchedToPrincipal: input.attempt?.switchedToPrincipal ?? false,
    branch: input.attempt?.branch ?? input.facts?.primaryBranch ?? null,
    principalBranch: input.attempt?.principalBranch ?? input.facts?.principalBranch ?? null,
    notice: input.attempt?.notice ?? null,
  };
}

/**
 * Release this session's primary-checkout claim and return the checkout to the principal branch.
 * A session that does not own the claim changes nothing: no release and no switch, so a
 * non-owner can never move another session's checkout. The claim is released even when the
 * return switch is rejected (dirty tree/conflict); the branch then stays and the notice says so.
 */
export async function releasePrimaryCheckout(
  input: PrimaryCheckoutSettlementInput,
): Promise<PrimaryCheckoutSettlement> {
  const options = claimOptions(input);
  const claim = getPrimaryClaim(input.repositoryId, options);
  if (claim === null || claim.sessionId !== input.sessionId) {
    const facts = await primaryBranchFacts(input.primaryPath, input.config ?? undefined);
    return settlement({ releasedClaim: false, attempt: null, facts });
  }
  releasePrimaryClaim({ repositoryId: input.repositoryId, sessionId: input.sessionId }, options);
  const attempt = await returnToPrincipal(input);
  return settlement({ releasedClaim: true, attempt });
}

/**
 * Reconcile a stale primary-checkout claim at session start/resume.
 *
 * - No claim: nothing to do.
 * - Dead owner (pid/start marker no longer alive): release the claim, then try the same normal
 *   return to the principal branch a live owner would get, reporting a notice when it fails.
 * - This session's own claim while the checkout is already on the principal branch (the human
 *   manually returned it): release the now-stale claim, with nothing left to switch.
 * - A live other session's claim, or this session's claim while it still owns a non-principal
 *   checkout: left completely untouched.
 */
export async function reconcileStalePrimaryClaim(
  input: PrimaryCheckoutSettlementInput,
): Promise<PrimaryCheckoutSettlement> {
  const options = claimOptions(input);
  const claim = getPrimaryClaim(input.repositoryId, options);
  if (claim === null) {
    const facts = await primaryBranchFacts(input.primaryPath, input.config ?? undefined);
    return settlement({ releasedClaim: false, attempt: null, facts });
  }
  const alive = isOwnerAlive({ pid: claim.ownerPid, startMarker: claim.ownerStartMarker });
  if (alive) {
    if (claim.sessionId !== input.sessionId) {
      const facts = await primaryBranchFacts(input.primaryPath, input.config ?? undefined);
      return settlement({ releasedClaim: false, attempt: null, facts });
    }
    const facts = await primaryBranchFacts(input.primaryPath, input.config ?? undefined);
    const manuallyReturned =
      facts.principalBranch !== null && facts.primaryBranch === facts.principalBranch;
    if (!manuallyReturned) return settlement({ releasedClaim: false, attempt: null, facts });
    const released = releasePrimaryClaim(
      { repositoryId: input.repositoryId, sessionId: claim.sessionId },
      options,
    );
    return {
      releasedClaim: released !== null,
      switchedToPrincipal: false,
      branch: facts.primaryBranch,
      principalBranch: facts.principalBranch,
      notice: null,
    };
  }
  const released = releasePrimaryClaim(
    { repositoryId: input.repositoryId, sessionId: claim.sessionId },
    options,
  );
  if (released === null) {
    const facts = await primaryBranchFacts(input.primaryPath, input.config ?? undefined);
    return settlement({ releasedClaim: false, attempt: null, facts });
  }
  const attempt = await returnToPrincipal(input);
  return settlement({ releasedClaim: true, attempt });
}
