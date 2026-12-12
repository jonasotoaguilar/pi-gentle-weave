/**
 * The reconciliation engine: three-way merge of the worker delta into the current parent,
 * candidate staging before any parent file changes, generation revalidation immediately before
 * publication, and journaled application.
 */

import { type ChangeEntry, mergeTrees } from "../git/index.ts";
import { assertFence, defaultStateDir } from "../registry/index.ts";
import {
  changedPathsBetween,
  readParentGeneration,
  readParentState,
  readPathStates,
  repositoryTopLevel,
  stageCandidate,
  treeEntries,
} from "./gitstate.ts";
import { withParentLock } from "./lock.ts";
import {
  type PublishJournalPayload,
  planEntries,
  publishCandidate,
  resolveWriter,
} from "./publish.ts";
import { verifyRoleProtection } from "./roles.ts";
import {
  type IntegrateChangesetOptions,
  type IntegrateChangesetResult,
  ParentChangedError,
  type PublishEntry,
} from "./types.ts";

/** Every path the worker delta mentions, including the source path of a rename. */
export function deltaPathsOf(changes: readonly ChangeEntry[]): string[] {
  const paths = new Set<string>();
  for (const change of changes) {
    paths.add(change.path);
    if (change.oldPath !== undefined) paths.add(change.oldPath);
  }
  return [...paths];
}

/** Whether applying the entry changes the parent worktree or its staged content. */
function entryChanges(entry: PublishEntry): boolean {
  const worktreeChanged =
    entry.before.worktreeExists !== entry.after.exists ||
    entry.before.hash !== entry.after.hash ||
    entry.before.mode !== entry.after.mode;
  const indexChanged =
    entry.staged && (entry.before.index?.hash ?? null) !== entry.after.hash && entry.after.exists;
  return worktreeChanged || indexChanged;
}

/**
 * Reconcile one changeset into the parent workspace.
 *
 * Serialised per parent through the registry lock (and an optional fence). The merge is computed
 * against the parent's *working-tree content*, the candidate is staged in a scratch index, and
 * the parent generation is revalidated immediately before the first byte is written.
 */
export async function integrateChangeset(
  options: IntegrateChangesetOptions,
): Promise<IntegrateChangesetResult> {
  const { parentWorkspaceId, changeset, registry } = options;
  const stateDir = options.stateDir ?? defaultStateDir();

  // Role protection is enforced here rather than only in the orchestrator, so a direct caller
  // cannot publish a result the producing role may not reconcile.
  if (verifyRoleProtection(changeset.role, changeset.changes).unexpected.length > 0) {
    return {
      applied: false,
      mergedTreeHash: null,
      candidateTreeHash: null,
      changedPaths: [],
      conflictPaths: [],
      journalId: null,
      parentRevision: null,
      parentGeneration: "",
      publishedGeneration: null,
      failure: "role_violation",
    };
  }

  const topLevel = await repositoryTopLevel(options.repoPath);

  return withParentLock(stateDir, parentWorkspaceId, options.lockTimeoutMs, async () => {
    if (options.fence !== undefined) {
      assertFence(parentWorkspaceId, options.fence, { dbPath: registry.dbPath });
    }

    const detection = await readParentState(topLevel, parentWorkspaceId);

    // `ours` is the parent's worktree content, so staged, unstaged and untracked parent content
    // is what the worker delta lands on; `base` is the worker's base, so nothing the worker
    // inherited from the parent is applied twice.
    const merge = await mergeTrees({
      repoPath: topLevel,
      base: changeset.baseTreeHash,
      ours: detection.worktreeTreeHash,
      theirs: changeset.resultTreeHash,
    });

    if (!merge.clean || merge.treeHash === null) {
      return {
        applied: false,
        mergedTreeHash: null,
        candidateTreeHash: null,
        changedPaths: [],
        conflictPaths: merge.conflicts,
        journalId: null,
        parentRevision: detection.headRevision,
        parentGeneration: detection.generation,
        publishedGeneration: null,
        failure: "conflict",
      };
    }

    const mergedTreeHash = merge.treeHash;
    // Publish the delta between the parent worktree and the merged candidate, not the paths the
    // worker named: a parent rename, move or typechange reaches the merge under its new path.
    const publishPaths = await changedPathsBetween(
      topLevel,
      detection.worktreeTreeHash,
      mergedTreeHash,
    );
    if (publishPaths.length === 0) {
      // The parent already holds the merged content: report success without a journal entry.
      return {
        applied: true,
        mergedTreeHash,
        candidateTreeHash: null,
        changedPaths: [],
        conflictPaths: [],
        journalId: null,
        parentRevision: detection.headRevision,
        parentGeneration: detection.generation,
        publishedGeneration: detection.generation,
        failure: null,
      };
    }

    const mergedEntries = await treeEntries(topLevel, mergedTreeHash);
    const pathStates = await readPathStates(topLevel);
    const entries = await planEntries({
      repoPath: topLevel,
      mergedEntries,
      deltaPaths: publishPaths,
      unstaged: pathStates.unstaged,
      untracked: pathStates.untracked,
    });
    const changedPaths = entries.filter(entryChanges).map((entry) => entry.path);

    const candidate = await stageCandidate({
      repoPath: topLevel,
      indexTreeHash: detection.indexTreeHash,
      entries: entries.map((entry) => ({
        path: entry.path,
        entry: mergedEntries.get(entry.path) ?? null,
      })),
    });

    try {
      await options.hooks?.beforePublish?.({
        repoPath: topLevel,
        parentWorkspaceId,
        parentGeneration: detection.generation,
        mergedTreeHash,
        candidateTreeHash: candidate.treeHash,
        entries,
      });

      // Revalidate immediately before publication: a parent that moved mid-flight aborts here
      // with nothing written.
      const current = await readParentGeneration(topLevel);
      if (current.generation !== detection.generation) {
        throw new ParentChangedError(parentWorkspaceId, detection.generation, current.generation);
      }

      const payload: PublishJournalPayload = {
        integrationId: options.integrationId ?? "unbound",
        parentWorkspaceId,
        repoPath: topLevel,
        preApplyCommit: detection.preApplyCommit,
        parentRevision: detection.headRevision,
        parentGeneration: detection.generation,
        mergedTreeHash,
        candidateTreeHash: candidate.treeHash,
        entries,
      };
      const publication = await publishCandidate({
        repoPath: topLevel,
        registry,
        payload,
        entries,
        contentDirectory: candidate.contentDirectory,
        writer: resolveWriter(options.hooks),
      });

      return {
        applied: publication.applied,
        mergedTreeHash,
        candidateTreeHash: candidate.treeHash,
        changedPaths: publication.applied ? changedPaths : [],
        conflictPaths: [],
        journalId: publication.journalId,
        parentRevision: detection.headRevision,
        parentGeneration: detection.generation,
        publishedGeneration: current.generation,
        failure: publication.failure,
      };
    } finally {
      await candidate.dispose();
    }
  });
}
