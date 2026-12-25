/**
 * Sub-workspaces: the delegated child of an ODD workspace (spec S6).
 *
 * A delegation is a sub-workspace of the parent's ODD, not a provisional
 * workspace of its own: it is named after the ODD plus the role
 * (`<odd-slug>--<role>`, or the parent workspace name plus the role suffix
 * when no ODD is bound), it is forked from the parent workspace's current
 * branch and HEAD — through the same snapshot capture an ordinary child
 * uses, so the child sees the parent's committed and uncommitted work —
 * with provenance `delegated`, and its record carries the parent's
 * `primaryOdd`/`activeOdd` so the panel groups it under the same ODD. The
 * kind stays the role (worker/verify), so a sub-workspace is never the ODD
 * owner (the ODD owner lookup only considers roots), it is cleaned with its
 * parent through the existing child-removal path, and the adoption scan
 * already skips it because it is a registered managed workspace.
 *
 * The parent ODD is read here, never written: no ODD file is copied and no
 * session state is rewritten. Creation reuses the ordinary child's
 * invariants — the configured concurrency bound (`childCapacity`), the
 * parent lock, the persisted intent and journal before any Git mutation,
 * the identity marker, provisioning and the delegation attachment.
 */

import { captureSnapshot } from "../git/index.ts";
import { newId, shortId } from "../ids.ts";
import { childPath, resolveWorkspaceName, sanitizeBranchName, slugify } from "../naming/index.ts";
import { provisionWorkspace, writeProvisionManifest } from "../provision/index.ts";
import type { AgentRole, RepositoryRecord, WorkspaceRecord } from "../types.ts";
import { childCapacity, cleanupFailedCreation } from "./create.ts";
import {
  acquireLocks,
  errorMessage,
  headRevision,
  type LifecycleEnv,
  lifecycleEnv,
  pathExists,
  releaseAll,
  requireRepository,
  requireWorkspace,
  workspaceScope,
} from "./env.ts";
import { ChildWorkspaceLimitError, LifecycleError } from "./errors.ts";
import type { ChildWorkspaceOptions } from "./types.ts";

/** Inputs of `createSubWorkspace`: the same delegation binding an ordinary child takes. */
export type SubWorkspaceOptions = ChildWorkspaceOptions;

/**
 * The sub-workspace name for one delegation of `parent`.
 *
 * With an ODD bound, the base is the ODD slug: the parent workspace's own
 * name when it was named after the ODD (stripping any role suffix an
 * already-delegated parent carries, so nested delegations keep the ODD
 * slug), otherwise the slug derived from the ODD path. Without an ODD, the
 * base is the parent workspace's name.
 */
export function subWorkspaceName(parent: WorkspaceRecord, role: AgentRole): string {
  const oddPath = parent.primaryOdd?.path ?? parent.activeOdd;
  let base = parent.displayName;
  if (oddPath !== null && oddPath !== undefined) {
    if (parent.namingSource === "odd") {
      base = parent.displayName.split("--")[0] ?? parent.displayName;
    } else {
      try {
        base = resolveWorkspaceName({ odd: { path: oddPath, title: null } }).name;
      } catch {
        base = parent.displayName;
      }
      if (base === "") base = parent.displayName;
    }
  }
  return `${base}--${role}`;
}

/** Whether a workspace record carries an ODD binding a delegation can derive from. */
export function carriesOdd(parent: WorkspaceRecord): boolean {
  return parent.primaryOdd !== null || parent.activeOdd !== null;
}

/**
 * Create a delegated sub-workspace of `parentWorkspaceId` for one delegation attempt.
 *
 * Explore runs without a child workspace; worker and verify get a worktree
 * on their own branch forked from the parent snapshot (the parent's HEAD
 * plus its uncommitted work), under the same child root and with the same
 * provisioning as an ordinary child. Creation is refused while the
 * configured concurrency bound is already reached.
 */
export async function createSubWorkspace(
  options: SubWorkspaceOptions,
): Promise<WorkspaceRecord | null> {
  const role = options.role;
  if (role === "explore") return null;
  if (role !== "worker" && role !== "verify") {
    throw new LifecycleError(`role ${role} has no isolated sub-workspace`);
  }

  const env = lifecycleEnv(options);
  const parent = requireWorkspace(env, options.parentWorkspaceId);
  const repository = requireRepository(env, parent.repositoryId);
  const delegation = env.registry.delegations.get(options.delegationId);
  if (delegation === null) {
    throw new LifecycleError(`delegation not found: ${options.delegationId}`);
  }
  if (delegation.parentWorkspaceId !== parent.id) {
    throw new LifecycleError(
      `delegation ${delegation.id} does not belong to workspace ${parent.id}`,
    );
  }
  if (delegation.role !== role) {
    throw new LifecycleError(
      `delegation ${delegation.id} has role ${delegation.role}, not ${role}`,
    );
  }

  const locks = acquireLocks(env, parent.id, repository.id);
  try {
    return await createSubLocked(env, repository, parent, options, role);
  } finally {
    releaseAll(locks);
  }
}

async function createSubLocked(
  env: LifecycleEnv,
  repository: RepositoryRecord,
  parent: WorkspaceRecord,
  options: SubWorkspaceOptions,
  role: "worker" | "verify",
): Promise<WorkspaceRecord> {
  const id = options.id ?? newId();
  const short = shortId(id);
  const started = env.now();
  const current = env.registry.workspaces.get(id);
  if (current !== null && current.creationState === "created") {
    if (current.parentWorkspaceId !== parent.id) {
      throw new LifecycleError(`workspace ${id} belongs to another parent workspace`);
    }
    return current;
  }

  const capacity = childCapacity(env, parent.id);
  if (capacity.exceeded) throw new ChildWorkspaceLimitError(capacity.limit, capacity.active);

  const name = subWorkspaceName(parent, role);
  const path = current?.path ?? childPath(repository.primaryPath, short, env.config);
  // Git branches cannot carry the display name's `--`: the branch is the
  // slugified name plus the short id, which keeps it unique per attempt.
  const branch = current?.branch ?? sanitizeBranchName(`${slugify(name) || "workspace"}-${short}`);

  const journalId = env.registry.journal.start(
    workspaceScope(parent.id),
    "workspace_child_create",
    {
      workspaceId: id,
      path,
      branch,
      role,
      displayName: name,
      provenance: "delegated",
    },
  );
  if (current === null) {
    env.registry.workspaces.createIntent({
      id,
      repositoryId: repository.id,
      kind: role,
      provenance: "delegated",
      displayName: name,
      namingSource: carriesOdd(parent) ? "odd" : "manual",
      path,
      branch,
      // The snapshot commit is only known after the capture below; it is recorded on completion.
      baseRevision: null,
      parentWorkspaceId: parent.id,
      lifecycle: "provisional",
    });
  }

  let worktreeCreated = false;
  try {
    const baseRevision = await resolveSubBaseRevision(env, parent, id, path, current);
    worktreeCreated = await pathExists(path);
    if (!worktreeCreated) {
      worktreeCreated = true;
      await env.git.createWorktree({
        repoPath: repository.primaryPath,
        path,
        branch,
        startPoint: baseRevision,
        ownerToken: id,
      });
    }
    const adminDir = await env.git.adminDir(path);
    if (adminDir === null) {
      throw new LifecycleError(
        `the created sub-workspace has no administrative directory: ${path}`,
      );
    }
    await env.git.writeIdentityMarker(adminDir, id);
    // Tracked and eligible untracked source is already in the snapshot, so provisioning adds only
    // the allowlisted local files and the dependencies; `materialize` is deliberately not passed.
    const provisioned = await provisionWorkspace({
      sourcePath: parent.path,
      workspacePath: path,
      allowlist: env.config.provisioning.allowlist,
      dependencyDirs: env.config.provisioning.dependencyDirs,
      nodeModules: env.config.provisioning.nodeModules,
    });
    await writeProvisionManifest(adminDir, provisioned.manifest, parent.path);
    env.registry.workspaces.markCreated(id, {
      gitAdminDir: adminDir,
      branch,
      baseRevision,
      lifecycle: "provisional",
    });
    // The parent's ODD refs are carried onto the child record (copied, never
    // shared): the panel groups the sub-workspace under the same ODD while
    // ownership stays with the root parent. Nothing is written to the ODD.
    const created = env.registry.workspaces.setOdd(id, {
      primaryOdd:
        parent.primaryOdd === null
          ? null
          : { path: parent.primaryOdd.path, aliases: [...parent.primaryOdd.aliases] },
      activeOdd: parent.activeOdd,
    });
    env.registry.delegations.attachChild(options.delegationId, id);
    env.registry.journal.complete(journalId, {
      workspaceId: id,
      path,
      adminDir,
      branch,
      displayName: name,
    });
    env.debug.log("create", {
      workspace: created.id,
      repository: repository.id,
      kind: created.kind,
      path: created.path,
      branch: created.branch,
      outcome: "created",
      durationMs: env.now() - started,
    });
    return created;
  } catch (error) {
    await cleanupFailedCreation(env, repository.primaryPath, path, branch, worktreeCreated, id);
    env.registry.workspaces.markFailed(id);
    env.registry.journal.fail(journalId, { workspaceId: id, path, error: errorMessage(error) });
    env.debug.log("create", {
      workspace: id,
      repository: repository.id,
      kind: role,
      path,
      outcome: "failed",
      durationMs: env.now() - started,
      reason: errorMessage(error),
    });
    throw error;
  }
}

/**
 * Resolve the base the sub-workspace is forked from: the parent's snapshot
 * (its current branch HEAD plus uncommitted work), pinned on the private
 * snapshot ref for as long as the sub-workspace exists. This is the same
 * resolution an ordinary child uses; a retried creation reuses the recorded
 * base, and an interrupted one whose record lost it is pinned to the
 * revision its worktree already has.
 */
async function resolveSubBaseRevision(
  env: LifecycleEnv,
  parent: WorkspaceRecord,
  id: string,
  path: string,
  current: WorkspaceRecord | null,
): Promise<string> {
  if (current !== null && current.baseRevision !== null) return current.baseRevision;
  if (await pathExists(path)) {
    const revision = await headRevision(env.git, path);
    if (revision !== null) return revision;
    throw new LifecycleError(`the interrupted sub-workspace has no revision: ${path}`);
  }
  if (!(await pathExists(parent.path))) {
    throw new LifecycleError(`cannot snapshot the parent workspace: ${parent.path} does not exist`);
  }
  const snapshot = await captureSnapshot(parent.path, { snapshotId: id });
  // A clean parent forks from its HEAD itself: the snapshot tree is the
  // HEAD tree, so the sub-workspace base is the parent branch HEAD rather
  // than the redundant snapshot commit. A dirty parent keeps the snapshot
  // commit, whose tree carries the uncommitted work.
  if (snapshot.headRevision !== null) {
    const headTree = await env.git.runGit(
      parent.path,
      ["rev-parse", "--verify", `${snapshot.headRevision}^{tree}`],
      { allowFailure: true },
    );
    if (headTree.code === 0 && headTree.stdout.trim() === snapshot.treeHash) {
      await env.git.runGit(parent.path, [
        "update-ref",
        `refs/pi-workspaces/snapshots/${id}`,
        snapshot.headRevision,
      ]);
      return snapshot.headRevision;
    }
  }
  return snapshot.commitHash;
}
