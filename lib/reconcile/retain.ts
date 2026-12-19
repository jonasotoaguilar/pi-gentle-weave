/**
 * Retention of a finished worker's result.
 *
 * Nothing integrates on its own (PRD 7, amended by S10): a finished worker's delta stays isolated
 * in its child workspace and in the changeset store until the parent decides. This module captures
 * that delta against the base snapshot the child was born from, persists it, and records the
 * integration as `pending`, which from here on means "captured, retained, awaiting the parent's
 * decision".
 *
 * The capture never commits on any branch: `captureChangeset` builds the result tree in a private
 * temporary index, so the child's index, HEAD and working files are exactly what the agent left.
 * Emptiness is judged against the base tree, the HEAD tree and the index tree together
 * (`buildRetainedWorktreeTree`), so a staged or committed edit the working copy later masked by
 * returning to the base content is retained with its real content, never removed as empty.
 * The result commit is pinned on `refs/pi-workspaces/changesets/<integrationId>` (the ref
 * convention `captureChangeset` already owns), so an aggressive `git gc` cannot prune the retained
 * result trees before the parent decides. A failure anywhere after the pin is written removes
 * that pin again, so a failed attempt never leaks an orphan changeset ref with no integration.
 */

import type { WorkspaceConfig } from "../config.ts";
import type { ChangeEntry } from "../git/index.ts";
import { captureChangeset, runGit } from "../git/index.ts";
import { buildRetainedWorktreeTree, commitTree, splitNul } from "../git/internal.ts";
import { newId } from "../ids.ts";
import { removeChildWorkspace } from "../lifecycle/child-removal.ts";
import type { Registry } from "../registry/index.ts";
import { defaultStateDir } from "../registry/index.ts";
import type { IntegrationId, WorkspaceId } from "../types.ts";
import { deltaPathsOf } from "./integrate.ts";
import { verifyRoleProtection } from "./roles.ts";
import { deleteChangesetRef, saveChangesetRecord } from "./store.ts";
import type { ChangesetDescriptor, ProtectedChange, VerifierFreshness } from "./types.ts";

export interface RetainWorkerResultOptions {
  registry: Registry;
  config: WorkspaceConfig;
  /** The finished worker or verify child workspace holding the result. */
  childWorkspaceId: WorkspaceId;
  /** Where the changeset record is persisted. Defaults to the state directory. */
  stateDir?: string;
  /** Lock directory of the child removal. Defaults to the state directory. */
  lockDir?: string;
  verifier?: VerifierFreshness | null;
}

export interface RetainedWorkerResult {
  /** Created integration, or null when the child held no delta at all. */
  integrationId: IntegrationId | null;
  files: {
    /** Every path the delta touches, including renamed-away paths. */
    changed: string[];
    /**
     * Paths that can never be reconciled because of the producing role (PRD 7). A textual merge
     * conflict is only known later, when the changeset is actually reconciled.
     */
    conflicts: string[];
  };
  /** True when the child held no delta: no integration record is created and the child is removed. */
  empty: boolean;
  /** Refused paths with their reason, retained for diagnosis instead of being integrated. */
  unexpectedChanges: ProtectedChange[];
}

const NOT_FRESH: VerifierFreshness = { fresh: false, revision: null };

/**
 * Capture, persist and retain the delta of one finished child workspace.
 *
 * An empty delta is not a decision (nothing to retain, nothing to integrate): it creates no
 * integration record and removes the child, whose content is by definition the base snapshot.
 */
export async function retainWorkerResult(
  options: RetainWorkerResultOptions,
): Promise<RetainedWorkerResult> {
  const { registry } = options;
  const stateDir = options.stateDir ?? defaultStateDir();
  const child = registry.workspaces.get(options.childWorkspaceId);
  if (child === null) {
    throw new Error(`workspace not found: ${options.childWorkspaceId}`);
  }
  if (child.kind === "root") {
    throw new Error(`only worker or verify child workspaces are retained: ${child.id}`);
  }
  const baseRevision = child.baseRevision;
  if (baseRevision === null) {
    throw new Error(`the child workspace has no recorded base snapshot: ${child.id}`);
  }
  const baseTreeHash = await resolveTreeHash(child.path, baseRevision);
  const delegation = registry.delegations.list({ childWorkspaceId: child.id }).at(-1) ?? null;
  const parentWorkspaceId = delegation?.parentWorkspaceId ?? child.parentWorkspaceId;
  const parent = parentWorkspaceId === null ? null : registry.workspaces.get(parentWorkspaceId);
  if (parent === null) {
    throw new Error(`the parent workspace of ${child.id} is not registered`);
  }

  // The integration id names the pin of the result trees, so it exists before the capture.
  const integrationId = newId();
  try {
    const capture = await captureChangeset(child.path, baseTreeHash, {
      changesetId: integrationId,
    });
    // A staged/committed edit masked by restoring the working copy to base never reaches the
    // working result tree above. Rebuild the retained tree against base/HEAD/index and, when it
    // differs, re-pin the changeset on the real content and recompute the delta from it.
    const retainedTree = await buildRetainedWorktreeTree(child.path, baseTreeHash);
    let resultTreeHash = capture.resultTreeHash;
    let resultCommitHash = capture.resultCommitHash;
    let changes = capture.changes;
    if (retainedTree.treeHash !== capture.resultTreeHash) {
      resultTreeHash = retainedTree.treeHash;
      resultCommitHash = await commitTree(
        child.path,
        resultTreeHash,
        retainedTree.headRevision,
        `pi-workspaces changeset ${integrationId}`,
      );
      await runGit(child.path, [
        "update-ref",
        `refs/pi-workspaces/changesets/${integrationId}`,
        resultCommitHash,
      ]);
      changes = await diffTreeChanges(child.path, baseTreeHash, resultTreeHash);
    }
    // The delegation records the role that produced the result; the workspace kind records what the
    // child was created for. Both agree in production and the delegation is the primary record.
    const role = delegation?.role ?? child.kind;
    const protection = verifyRoleProtection(role, changes);
    const files = {
      changed: deltaPathsOf(changes),
      conflicts: protection.unexpected.map((change) => change.path),
    };

    if (changes.length === 0) {
      // There is no changeset to retain, so its pin must not outlive this call.
      await deleteChangesetRef(child.path, integrationId);
      await removeChildWorkspace({
        registry,
        config: options.config,
        ...(options.lockDir === undefined ? {} : { lockDir: options.lockDir }),
        workspaceId: child.id,
        expectedTreeHash: resultTreeHash,
        reason: "no delta to retain",
      });
      return { integrationId: null, files, empty: true, unexpectedChanges: [] };
    }

    const descriptor: ChangesetDescriptor = {
      workspacePath: child.path,
      role,
      baseTreeHash,
      resultTreeHash,
      baseRevision,
      changes,
      // `createChildWorkspace` pins the base snapshot on `refs/pi-workspaces/snapshots/<childId>`.
      snapshotId: child.id,
    };
    // Persist the record before creating the integration row, so a failure here leaves
    // neither a row pointing at a missing record nor (via the catch) a pin without one.
    await saveChangesetRecord(stateDir, {
      id: integrationId,
      integrationId,
      parentWorkspaceId: parent.id,
      repoPath: parent.path,
      delegationId: delegation?.id ?? null,
      descriptor,
      verifier: options.verifier ?? NOT_FRESH,
      createdAt: Date.now(),
    });

    // The integration is created only for a real delta: an empty capture is not a decision.
    registry.integrations.create({
      id: integrationId,
      workspaceId: child.id,
      delegationId: delegation?.id ?? null,
      status: "pending",
      sourceRevision: resultCommitHash,
      targetRevision: baseRevision,
    });
    if (delegation !== null) {
      registry.delegations.setIntegrationStatus(delegation.id, "pending");
    }

    return {
      integrationId,
      files,
      empty: false,
      unexpectedChanges: protection.unexpected,
    };
  } catch (error) {
    // The capture may already have pinned this attempt's changeset ref; a failed retention
    // must leave the private refs exactly as they were, never an orphan pin with no record.
    // Deleting an absent ref is a no-op, and a cleanup failure must not mask the real one.
    try {
      await deleteChangesetRef(child.path, integrationId);
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

/**
 * Tree delta between base and the retained tree, preserving renames and modes. Used only when
 * the retained tree was overlaid from HEAD/index: the working-tree capture already computed
 * the same delta for the common case.
 */
async function diffTreeChanges(
  repoPath: string,
  baseTreeHash: string,
  resultTreeHash: string,
): Promise<ChangeEntry[]> {
  const { stdout } = await runGit(repoPath, [
    "diff-tree",
    "-r",
    "-z",
    "-M",
    "--no-commit-id",
    "--raw",
    baseTreeHash,
    resultTreeHash,
  ]);
  const tokens = splitNul(stdout);
  const changes: ChangeEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const header = tokens[index];
    if (header === undefined) break;
    if (!header.startsWith(":")) {
      index += 1;
      continue;
    }
    const fields = header.slice(1).split(" ");
    const oldMode = fields[0];
    const newMode = fields[1];
    const oldSha = fields[2];
    const newSha = fields[3];
    const statusCode = fields[4];
    if (!oldMode || !newMode || !oldSha || !newSha || !statusCode) {
      index += 1;
      continue;
    }
    const path = tokens[index + 1];
    if (statusCode.startsWith("R")) {
      const newPath = tokens[index + 2];
      index += 3;
      if (path === undefined || newPath === undefined) continue;
      const entry: ChangeEntry = { path: newPath, status: "renamed", oldPath: path };
      if (newMode !== "000000") entry.mode = newMode;
      changes.push(entry);
      continue;
    }
    index += 2;
    if (path === undefined) continue;
    let status: ChangeEntry["status"] = "modified";
    if (statusCode.startsWith("A") || oldMode === "000000") status = "added";
    else if (statusCode.startsWith("D") || newMode === "000000") status = "deleted";
    else if (statusCode.startsWith("T")) status = "typechange";
    else if (oldMode !== newMode && oldSha === newSha) status = "mode";
    const entry: ChangeEntry = { path, status };
    if (status !== "deleted" && newMode !== "000000") entry.mode = newMode;
    changes.push(entry);
  }
  return changes;
}

/** Tree hash of the recorded base revision, or a clear failure when it cannot be read. */
async function resolveTreeHash(cwd: string, revision: string): Promise<string> {
  const result = await runGit(cwd, ["rev-parse", "--verify", `${revision}^{tree}`], {
    allowFailure: true,
  });
  const treeHash = result.stdout.trim();
  if (result.code !== 0 || treeHash === "") {
    throw new Error(`the child workspace has no usable base snapshot: ${revision}`);
  }
  return treeHash;
}
