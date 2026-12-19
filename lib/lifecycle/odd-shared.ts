import { lstat, mkdir, readlink, realpath, rmdir, symlink, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { GitResult, RunGitOptions } from "../git/index.ts";
import { runGit as defaultRunGit } from "../git/index.ts";
import { ensureLocalExclude } from "../git/local-exclude.ts";
import { symlinkType } from "../provision/node-modules.ts";
import { LifecycleError } from "./errors.ts";

/** Marker comment guarding the local exclude rule for the shared `odd/` directory. */
export const SHARED_ODD_EXCLUDE_MARKER = "# pi-workspaces: shared odd";
/** Local exclude rule (real `odd/` dir) appended once to the common-dir `info/exclude`. */
export const SHARED_ODD_EXCLUDE_RULE = "/odd/";

/** How `odd/` exists in the tracked tree at the base revision. */
export type OddLayout = "versioned" | "shared";

/** Minimal Git runner shape, satisfied by {@link GitOps.runGit} and the plain Git runner. */
export type OddGitRunner = (
  cwd: string,
  args: readonly string[],
  options?: RunGitOptions,
) => Promise<GitResult>;

export interface EnsureSharedOddOptions {
  /** Primary checkout path: its `odd/tasks` is the shared link target. */
  primaryPath: string;
  /** New worktree path receiving the real `odd/` dir and `odd/tasks` symlink. */
  workspacePath: string;
  /** Tree to detect the layout from; defaults to `HEAD`. */
  baseRevision?: string | undefined;
  /** Git runner override (lifecycle env in wiring, real runner by default). */
  runGit?: OddGitRunner;
}

export interface EnsureSharedOddResult {
  layout: OddLayout;
  /** True in shared mode once `odd/tasks` links to the primary (created or pre-existing). */
  linked: boolean;
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Detect the `odd/` layout from the tracked tree alone, independent of which ignore
 * source (project `.gitignore`, a global/user excludes file, or `info/exclude`) marks
 * `odd/` ignored: any tracked `odd` entry at `baseRevision` means versioned.
 */
export async function detectOddLayout(
  primaryPath: string,
  baseRevision?: string,
  runGit: OddGitRunner = defaultRunGit,
): Promise<OddLayout> {
  const revision = baseRevision ?? "HEAD";
  const result = await runGit(primaryPath, ["ls-tree", revision, "--", "odd"], {
    allowFailure: true,
  });
  // No tracked tree yet (e.g. an unborn HEAD) carries no versioned `odd/`.
  if (result.code !== 0) return "shared";
  return result.stdout.trim().length > 0 ? "versioned" : "shared";
}

/**
 * Whether a symlink at `linkPath` resolves to `expectedReal`. A dangling correct link
 * (target just created, so this cannot be dangling in practice) compares by raw target.
 */
async function symlinkPointsTo(linkPath: string, expectedReal: string): Promise<boolean> {
  const resolved = await realpath(linkPath).catch(() => null);
  if (resolved !== null) return resolved === expectedReal;
  const raw = await readlink(linkPath).catch(() => null);
  if (raw === null) return false;
  return resolve(dirname(linkPath), raw) === expectedReal;
}

/**
 * Hide the shared `odd/` directory with a local exclude rule only when Git does not
 * already ignore it. Caller must have created the real `<ws>/odd` dir and its
 * `odd/tasks` symlink first: `git check-ignore -q -- odd` in the worktree then decides.
 * When any existing source (project `.gitignore`, nested ignore, global/user excludes
 * file, or an existing `info/exclude` rule) already ignores `odd`, every exclude file
 * is left untouched. Only when `odd` is not ignored at all is the marked `/odd/` rule
 * appended exactly once to the repository's common-dir `info/exclude`, resolved through
 * Git from `cwd` (a linked worktree resolves to the common dir), never touching any
 * tracked `.gitignore`.
 */
export async function ensureSharedOddExcluded(
  cwd: string,
  runGit: OddGitRunner = defaultRunGit,
): Promise<void> {
  await ensureLocalExclude(cwd, "odd", SHARED_ODD_EXCLUDE_MARKER, SHARED_ODD_EXCLUDE_RULE, {
    runGit,
    subject: "shared odd",
    makeError: (message) => new LifecycleError(message),
  });
}

/**
 * Apply the `odd/` layout for a freshly created worktree.
 *
 * Versioned repos are untouched. In shared mode (unversioned `odd/`, whether ignored by
 * the project, a global excludes file, or not ignored at all): first ensure
 * `<primary>/odd/tasks` exists, then create a real `<workspace>/odd` directory holding a
 * symlink `odd/tasks` → absolute `<primary>/odd/tasks`, then hide `odd/` via the local
 * common-dir exclude only when Git does not already ignore it (`git check-ignore -q --
 * odd`); an already-ignored `odd/` leaves every exclude file untouched. Idempotent; a
 * foreign symlink or real directory is never deleted
 * or overwritten — the call fails closed instead. On failure after creating its own
 * symlink/dir, only those creations are rolled back. If a project/global negation
 * (e.g. a committed `.gitignore` `!/odd/`) overrides the local exclude so `odd/` stays
 * visible, verification fails closed with a {@link LifecycleError}: the exclude append
 * made by this call is rolled back by `ensureLocalExclude`, and this call's
 * symlink/dir creations are rolled back below, so nothing can be staged.
 */
export async function ensureSharedOdd(
  options: EnsureSharedOddOptions,
): Promise<EnsureSharedOddResult> {
  const runGit = options.runGit ?? defaultRunGit;
  const layout = await detectOddLayout(options.primaryPath, options.baseRevision, runGit);
  if (layout === "versioned") return { layout, linked: false };

  const primaryTasks = join(options.primaryPath, "odd", "tasks");
  // Link target first, recursively, so the symlink can never dangle.
  await mkdir(primaryTasks, { recursive: true });
  const primaryTasksReal = await realpath(primaryTasks);

  const workspaceOdd = join(options.workspacePath, "odd");
  const workspaceTasks = join(workspaceOdd, "tasks");
  let createdOddDir = false;
  let createdLink = false;
  try {
    let oddInfo: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      oddInfo = await lstat(workspaceOdd);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    if (oddInfo === null) {
      await mkdir(workspaceOdd);
      createdOddDir = true;
    } else if (oddInfo.isSymbolicLink() || !oddInfo.isDirectory()) {
      throw new LifecycleError(
        `shared odd: ${workspaceOdd} exists and is not a real directory; leaving it untouched`,
      );
    }

    let tasksInfo: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      tasksInfo = await lstat(workspaceTasks);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    if (tasksInfo === null) {
      await symlink(primaryTasksReal, workspaceTasks, symlinkType(await lstat(primaryTasksReal)));
      createdLink = true;
    } else if (tasksInfo.isSymbolicLink()) {
      if (!(await symlinkPointsTo(workspaceTasks, primaryTasksReal))) {
        throw new LifecycleError(
          `shared odd: ${workspaceTasks} is a symlink to a different target; leaving it untouched`,
        );
      }
    } else {
      throw new LifecycleError(
        `shared odd: ${workspaceTasks} exists and is not a symlink to the primary odd/tasks; leaving it untouched`,
      );
    }

    await ensureSharedOddExcluded(options.workspacePath, runGit);
    return { layout, linked: true };
  } catch (error) {
    // Roll back only what this call created; pre-existing entries stay untouched.
    // (An exclude append created by this call was already rolled back inside
    // `ensureLocalExclude` before it threw.)
    if (createdLink) await unlink(workspaceTasks).catch(() => undefined);
    if (createdOddDir) await rmdir(workspaceOdd).catch(() => undefined);
    throw error;
  }
}
