import {
  ensureLocalExclude,
  isInsideGitWorkTree,
  type LocalExcludeGitRunner,
  readLocalExcludeContent,
  resolveLocalExcludePath,
  restoreLocalExcludeContent,
} from "../git/local-exclude.ts";
import { ProvisionError } from "./errors.ts";

/** Marker comment guarding the local exclude rules for provisioned dependency dirs/symlinks. */
export const PROVISIONED_EXCLUDE_MARKER = "# pi-workspaces: provisioned symlinks";

/** A path provisioning created inside the workspace that Git must never see untracked. */
export interface ProvisionedPath {
  /** Workspace-relative POSIX path (no leading `/`, no `..`). */
  path: string;
  /** `dir` for a real provisioned dependency directory, `path` for a standalone created path. */
  kind: "dir" | "path";
}

/** Escape one repository-relative POSIX path for a gitignore pattern (real-Git probed). */
function escapePattern(relativePosixPath: string): string {
  let escaped = "";
  for (let index = 0; index < relativePosixPath.length; index += 1) {
    const char = relativePosixPath.charAt(index);
    const trailingSpace = char === " " && relativePosixPath.slice(index).trim() === "";
    if (
      char === "\\" ||
      char === "*" ||
      char === "?" ||
      char === "[" ||
      char === "]" ||
      trailingSpace ||
      (index === 0 && (char === "#" || char === "!"))
    ) {
      escaped += `\\${char}`;
    } else {
      escaped += char;
    }
  }
  return escaped;
}

/**
 * The anchored `info/exclude` rule covering one provisioned path: `/relativeDir/` for a real
 * dependency directory or the exact anchored `/relativePath` for a standalone created symlink.
 * Throws (fail-closed) when the path cannot be represented safely in one ignore line.
 */
export function anchoredExcludeRule(provisioned: ProvisionedPath): string {
  const { path, kind } = provisioned;
  const reject = (reason: string): never => {
    throw new ProvisionError(
      "git-exclude-failed",
      `Provisioning cannot safely exclude "${path}": ${reason}`,
      path,
    );
  };
  if (path === "" || path.trim() !== path) reject("path is empty or has surrounding whitespace");
  if (path.includes("\0") || path.includes("\n") || path.includes("\r")) {
    reject("path contains a character that cannot appear in an ignore rule");
  }
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) reject("path must be workspace-relative");
  if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    reject("path must be a normalized relative path");
  }
  const escaped = escapePattern(path);
  return kind === "dir" ? `/${escaped}/` : `/${escaped}`;
}

/**
 * Guarantee every provisioned dependency dir / standalone created symlink in `workspacePath`
 * can never appear untracked or staged. For each path, `git check-ignore -q` in the worktree
 * decides: already ignored (project `.gitignore`, nested ignore, global/user `core.excludesFile`,
 * existing `info/exclude`) → no exclude file is touched at all; not ignored → the marked anchored
 * rule is appended once to the repository's common `info/exclude`, resolved via
 * `git rev-parse --git-path info/exclude`. Tracked `.gitignore` is never edited and ignore rules
 * never affect tracked/versioned files. A workspace that is not a Git work tree (plain fixture
 * dirs) is left alone. Failures surface as {@link ProvisionError} without touching the Git index.
 *
 * The common `info/exclude` content is snapshotted before any path is ensured: each per-path
 * call rolls back only its own append on failure, so without the snapshot an earlier path's
 * successful append (e.g. `/a-deps/`) would leak when a later path fails (e.g. `!/deps/`).
 * On any failure the full pre-call snapshot is restored when this call changed the file,
 * preserving pre-existing user rules byte-for-byte, and the original error is rethrown.
 */
export async function ensureProvisionedPathsExcluded(
  workspacePath: string,
  paths: readonly ProvisionedPath[],
  runGit?: LocalExcludeGitRunner,
): Promise<void> {
  if (paths.length === 0) return;
  // Build (and validate) every rule first so an unrepresentable path fails before any append.
  const rules = paths.map((provisioned) => ({
    path: provisioned.path,
    rule: anchoredExcludeRule(provisioned),
  }));
  if (!(await isInsideGitWorkTree(workspacePath, runGit))) return;
  // Snapshot before ensuring any path. If the snapshot cannot be taken, per-path
  // resolution below surfaces the failure before appending (already-ignored paths
  // append nothing), and no rollback snapshot is available.
  let excludePath: string | null = null;
  let snapshot: string | null = null;
  let snapshotTaken = false;
  try {
    excludePath = await resolveLocalExcludePath(workspacePath, { runGit });
    snapshot = await readLocalExcludeContent(excludePath);
    snapshotTaken = true;
  } catch {
    excludePath = null;
    snapshotTaken = false;
  }
  try {
    for (const { path, rule } of rules) {
      await ensureLocalExclude(workspacePath, path, PROVISIONED_EXCLUDE_MARKER, rule, {
        runGit,
        subject: `provisioned path ${path}`,
        makeError: (message) => new ProvisionError("git-exclude-failed", message, path),
      });
    }
  } catch (error) {
    if (snapshotTaken && excludePath !== null) {
      try {
        const current = await readLocalExcludeContent(excludePath);
        if (current !== snapshot) {
          await restoreLocalExcludeContent(excludePath, snapshot);
        }
      } catch {
        // Best effort: the original guard failure must be reported, not masked.
      }
    }
    throw error;
  }
}
