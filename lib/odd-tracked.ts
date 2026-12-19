/**
 * Engine for `/odd-tracked` (odd-tracked-command T1, S1-S4): toggles whether
 * `odd/` is versioned by managing ONE marked `/odd/` rule in the repository's
 * common `info/exclude` (resolved through Git, so linked worktrees share it),
 * never by editing a tracked `.gitignore` or any global config/excludes file.
 *
 * - Disable (`off`): append the marked rule once (the same marker/rule the
 *   shared-odd helper uses, via `lib/git/local-exclude.ts`) and untrack tracked
 *   `odd/` files from the current index, leaving them on disk.
 * - Enable (`on`): remove only our marked rule, then stage regular files
 *   under `odd/` (never symlinks). When a project `.gitignore` or a global
 *   excludes file already ignores `odd/`, that policy is reported and nothing
 *   is staged or edited. When a shared `odd/tasks` symlink exists in the
 *   current or any linked worktree and no policy hides it, `on` is refused
 *   with the local rule left intact, so the symlink can never be exposed.
 *
 * Every expected failure (outside a Git repository, policy, symlink refusal,
 * a failed Git write) returns a result object instead of throwing; a failed
 * write after the exclude file changed best-effort restores its snapshot.
 */

import { lstat, readdir, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  appendMarkedLocalExclude,
  hasMarkedLocalExclude,
  isInsideGitWorkTree,
  type LocalExcludeGitRunner,
  readLocalExcludeContent,
  removeMarkedLocalExclude,
  resolveLocalExcludePath,
  restoreLocalExcludeContent,
  withoutMarkedLocalExclude,
} from "./git/local-exclude.ts";
import type { GitResult, RunGitOptions } from "./git/runner.ts";
import { runGit as defaultRunGit } from "./git/runner.ts";
import { SHARED_ODD_EXCLUDE_MARKER, SHARED_ODD_EXCLUDE_RULE } from "./lifecycle/odd-shared.ts";

/** The marked local rule `/odd-tracked` manages (shared with the shared-odd helper). */
export const ODD_TRACKED_EXCLUDE_MARKER = SHARED_ODD_EXCLUDE_MARKER;
/** The rule the marker guards. */
export const ODD_TRACKED_EXCLUDE_RULE = SHARED_ODD_EXCLUDE_RULE;

export type OddTrackedState = "on" | "off" | "never";
export type OddTrackedStatusState = OddTrackedState | "not-git";

export interface OddTrackedStatus {
  state: OddTrackedStatusState;
  /** One-line headline, e.g. `versioning: off (disabled for this repository)`. */
  message: string;
  /** Supporting detail naming the policy source or the local exclude; empty when none applies. */
  detail: string;
  /** Project/global ignore policy (a source other than `info/exclude`) ignores `odd/`. */
  policyIgnored: boolean;
  /** Absolute source path of the winning policy pattern, when {@link policyIgnored}. */
  policySource?: string | undefined;
  /** Our marked rule (or any `info/exclude` rule) currently hides `odd/`. */
  locallyDisabled: boolean;
  topLevel?: string;
  excludePath?: string;
}

export interface OddTrackedResult {
  ok: boolean;
  action: "on" | "off";
  state: OddTrackedStatusState;
  message: string;
  policyIgnored: boolean;
  policySource?: string | undefined;
  /** Regular files staged by an `on` (empty for `off`, policy and refusals). */
  stagedFiles: string[];
  /** True when `on` refused because a shared symlink would be exposed. */
  refused?: boolean;
}

export interface OddTrackedOptions {
  runGit?: LocalExcludeGitRunner | undefined;
}

type Runner = (cwd: string, args: readonly string[], options?: RunGitOptions) => Promise<GitResult>;

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}

/** Absolute form of a `check-ignore` source (relative sources are against the worktree root). */
function sourceAbsolute(topLevel: string, source: string): string {
  return isAbsolute(source) ? resolve(source) : resolve(topLevel, source);
}

/** Describe a policy source the way the panel/notice reads: project gitignore, global file, or path. */
async function describePolicySource(
  topLevel: string,
  source: string,
  runGit: Runner,
): Promise<string> {
  const absolute = sourceAbsolute(topLevel, source);
  if (basename(absolute) === ".gitignore") return `project .gitignore (${absolute})`;
  const configured = await runGit(topLevel, ["config", "--get", "core.excludesFile"], {
    allowFailure: true,
  });
  let globalFile = configured.stdout.trim();
  if (globalFile.startsWith("~/")) {
    const home = process.env.HOME ?? "";
    globalFile = home === "" ? globalFile : join(home, globalFile.slice(2));
  }
  if (globalFile !== "" && resolve(globalFile) === absolute) {
    return `global excludes file (${absolute})`;
  }
  return absolute;
}

interface PolicyProbe {
  policyIgnored: boolean;
  /** True when the winning pattern came from `info/exclude` (a local, non-policy rule). */
  localIgnored: boolean;
  source?: string;
  pattern?: string;
}

/**
 * Whether `odd/` is ignored by policy — a source OTHER than the common
 * `info/exclude`. `git check-ignore -v --no-index` reports only the winning
 * pattern, and our marked rule would shadow any policy beneath it, so when
 * the marked block is present it is removed in memory, written, probed, and
 * the original bytes are restored before returning (finally).
 */
async function probeIgnore(
  topLevel: string,
  excludePath: string,
  content: string | null,
  runGit: Runner,
): Promise<PolicyProbe> {
  const marked =
    content !== null &&
    hasMarkedLocalExclude(content, ODD_TRACKED_EXCLUDE_MARKER, ODD_TRACKED_EXCLUDE_RULE);
  const check = async (): Promise<PolicyProbe> => {
    const result = await runGit(topLevel, ["check-ignore", "-v", "--no-index", "--", "odd"], {
      allowFailure: true,
    });
    if (result.code === 1) return { policyIgnored: false, localIgnored: false };
    if (result.code !== 0) {
      throw new Error(
        `cannot check whether odd/ is ignored: ${firstLine(result.stderr) || `git check-ignore exited ${result.code}`}`,
      );
    }
    const line = firstLine(result.stdout);
    const tabAt = line.indexOf("\t");
    const left = tabAt >= 0 ? line.slice(0, tabAt) : line;
    const match = /^(.*):(\d+):([\s\S]*)$/.exec(left);
    const source = match?.[1] ?? left;
    const pattern = match?.[3] ?? "";
    if (sourceAbsolute(topLevel, source) === resolve(excludePath)) {
      return { policyIgnored: false, localIgnored: true, source, pattern };
    }
    return { policyIgnored: true, localIgnored: false, source, pattern };
  };
  if (!marked || content === null) return check();
  await writeFile(
    excludePath,
    withoutMarkedLocalExclude(content, ODD_TRACKED_EXCLUDE_MARKER, ODD_TRACKED_EXCLUDE_RULE),
  );
  try {
    return await check();
  } finally {
    await restoreLocalExcludeContent(excludePath, content).catch(() => undefined);
  }
}

async function topLevelOf(cwd: string, runGit: Runner): Promise<string | null> {
  if (!(await isInsideGitWorkTree(cwd, runGit))) return null;
  const result = await runGit(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel"], {
    allowFailure: true,
  });
  const top = result.stdout.trim();
  if (result.code !== 0 || top === "") return null;
  return resolve(top);
}

function stateOf(probe: PolicyProbe, marked: boolean): OddTrackedState {
  if (probe.policyIgnored) return "never";
  if (marked || probe.localIgnored) return "off";
  return "on";
}

function messageFor(state: OddTrackedState): string {
  if (state === "never") return "versioning: never (ignored by gitignore)";
  if (state === "off") return "versioning: off (disabled for this repository)";
  return "versioning: on";
}

/** Current `/odd-tracked` status for `cwd` (a not-git directory reports `not-git`, never throws). */
export async function getOddTrackedStatus(
  cwd: string,
  options: OddTrackedOptions = {},
): Promise<OddTrackedStatus> {
  const runGit: Runner = options.runGit ?? defaultRunGit;
  const topLevel = await topLevelOf(cwd, runGit);
  if (topLevel === null) {
    return {
      state: "not-git",
      message: "versioning: unknown (not a git repository)",
      detail: "",
      policyIgnored: false,
      locallyDisabled: false,
    };
  }
  const excludePath = await resolveLocalExcludePath(topLevel, { runGit });
  const content = await readLocalExcludeContent(excludePath);
  const marked =
    content !== null &&
    hasMarkedLocalExclude(content, ODD_TRACKED_EXCLUDE_MARKER, ODD_TRACKED_EXCLUDE_RULE);
  const probe = await probeIgnore(topLevel, excludePath, content, runGit);
  const state = stateOf(probe, marked);
  const policySource =
    probe.policyIgnored && probe.source !== undefined
      ? sourceAbsolute(topLevel, probe.source)
      : undefined;
  let detail = "";
  if (state === "never" && policySource !== undefined) {
    detail = `ignored by ${await describePolicySource(topLevel, policySource, runGit)}`;
  } else if (state === "off") {
    detail = "disabled by local exclude rule (info/exclude)";
  }
  return {
    state,
    message: messageFor(state),
    detail,
    policyIgnored: probe.policyIgnored,
    ...(policySource !== undefined ? { policySource } : {}),
    locallyDisabled: marked || probe.localIgnored,
    topLevel,
    excludePath,
  };
}

/** Every worktree path of the repository (`git worktree list --porcelain -z`). */
async function worktreePaths(topLevel: string, runGit: Runner): Promise<string[]> {
  const result = await runGit(topLevel, ["worktree", "list", "--porcelain", "-z"], {
    allowFailure: true,
  });
  if (result.code !== 0) return [topLevel];
  const paths: string[] = [];
  for (const block of result.stdout.split("\0")) {
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) paths.push(resolve(line.slice("worktree ".length)));
    }
  }
  return paths.length > 0 ? paths : [topLevel];
}

/**
 * A shared-symlink hazard: a symlink at `odd/` or `odd/tasks` in any worktree.
 * Exposing it via `on` would version the link (and potentially its target's
 * namespace), so Enable refuses while one exists and no policy hides `odd/`.
 */
async function sharedSymlinkHazard(topLevel: string, runGit: Runner): Promise<string | null> {
  for (const root of await worktreePaths(topLevel, runGit)) {
    for (const rel of ["odd", "odd/tasks"]) {
      try {
        const info = await lstat(join(root, rel));
        if (info.isSymbolicLink()) return join(root, rel);
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
    }
  }
  return null;
}

/** Regular files under `<top>/odd`, relative POSIX paths; symlinks (files and dirs) are skipped, never followed. */
async function regularOddFiles(topLevel: string): Promise<string[]> {
  const oddRoot = join(topLevel, "odd");
  let rootInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    rootInfo = await lstat(oddRoot);
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return [];
  const found: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await readdir(dir)) {
      const childRel = rel === "" ? entry : `${rel}/${entry}`;
      const info = await lstat(join(dir, entry));
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) await walk(join(dir, entry), childRel);
      else if (info.isFile()) found.push(childRel);
    }
  };
  await walk(oddRoot, "odd");
  return found.sort();
}

/** Tracked (index) paths under `odd/`, for keeping tracked files stageable under partial ignores. */
async function trackedOddFiles(topLevel: string, runGit: Runner): Promise<Set<string>> {
  const result = await runGit(topLevel, ["ls-files", "--cached", "-z", "--", "odd"], {
    allowFailure: true,
  });
  if (result.code !== 0) return new Set();
  return new Set(result.stdout.split("\0").filter((p) => p !== ""));
}

function resultBase(
  action: "on" | "off",
  state: OddTrackedStatusState,
  message: string,
  policy: { policyIgnored: boolean; policySource?: string | undefined },
): OddTrackedResult {
  return {
    ok: true,
    action,
    state,
    message,
    policyIgnored: policy.policyIgnored,
    ...(policy.policySource !== undefined ? { policySource: policy.policySource } : {}),
    stagedFiles: [],
  };
}

function notGitResult(action: "on" | "off"): OddTrackedResult {
  return {
    ...resultBase(action, "not-git", "odd-tracked: not a git repository; nothing was changed", {
      policyIgnored: false,
    }),
    ok: false,
  };
}

/**
 * Disable (`off`): record our marked rule in the common `info/exclude` and
 * untrack currently tracked `odd/` files from the current index (files stay
 * on disk). Idempotent; on a failed untrack the exclude snapshot is restored.
 */
export async function disableOddVersioning(
  cwd: string,
  options: OddTrackedOptions = {},
): Promise<OddTrackedResult> {
  const runGit: Runner = options.runGit ?? defaultRunGit;
  const topLevel = await topLevelOf(cwd, runGit);
  if (topLevel === null) return notGitResult("off");
  const status = await getOddTrackedStatus(topLevel, options).catch(() => null);
  const appended = await appendMarkedLocalExclude(
    topLevel,
    ODD_TRACKED_EXCLUDE_MARKER,
    ODD_TRACKED_EXCLUDE_RULE,
    { runGit },
  );
  const removed = await runGit(
    topLevel,
    ["rm", "-r", "--cached", "--ignore-unmatch", "--", "odd"],
    {
      allowFailure: true,
    },
  );
  if (removed.code !== 0) {
    let restoredNote = "the local exclude rule was restored";
    try {
      await restoreLocalExcludeContent(appended.excludePath, appended.contentBefore);
    } catch {
      restoredNote = "the local exclude rule could not be restored; check info/exclude";
    }
    return {
      ...resultBase(
        "off",
        status?.state ?? "off",
        `odd versioning could not be disabled: ${firstLine(removed.stderr) || "git rm failed"}; ${restoredNote}`,
        { policyIgnored: status?.policyIgnored ?? false, policySource: status?.policySource },
      ),
      ok: false,
    };
  }
  const policy = {
    policyIgnored: status?.policyIgnored ?? false,
    policySource: status?.policySource,
  };
  // Under a policy ignore the honest headline stays "never"; the local switch is still recorded.
  const state = policy.policyIgnored ? "never" : "off";
  return resultBase(
    "off",
    state,
    policy.policyIgnored
      ? `${messageFor("never")} (local switch recorded; policy unchanged)`
      : messageFor("off"),
    policy,
  );
}

/**
 * Enable (`on`): remove our marked rule and stage regular files under `odd/`.
 * Policy-ignored repos report the policy and stage nothing; a shared
 * `odd/tasks` symlink (current or linked worktree, not hidden by policy)
 * refuses the operation with the local rule intact. A failed stage restores
 * the exclude snapshot.
 */
export async function enableOddVersioning(
  cwd: string,
  options: OddTrackedOptions = {},
): Promise<OddTrackedResult> {
  const runGit: Runner = options.runGit ?? defaultRunGit;
  const topLevel = await topLevelOf(cwd, runGit);
  if (topLevel === null) return notGitResult("on");
  const status = await getOddTrackedStatus(topLevel, options);

  if (status.policyIgnored) {
    await removeMarkedLocalExclude(topLevel, ODD_TRACKED_EXCLUDE_MARKER, ODD_TRACKED_EXCLUDE_RULE, {
      runGit,
    });
    const described = await describePolicySource(topLevel, status.policySource ?? "", runGit).catch(
      () => status.policySource ?? "gitignore",
    );
    return resultBase(
      "on",
      "never",
      `${messageFor("never")}; ${described} still ignores odd/; nothing was staged`,
      {
        policyIgnored: true,
        policySource: status.policySource,
      },
    );
  }

  const hazard = await sharedSymlinkHazard(topLevel, runGit);
  if (hazard !== null) {
    return {
      ...resultBase(
        "on",
        status.state,
        `odd versioning was not enabled: ${hazard} is a symlink; the local exclude rule was left intact so the shared odd/tasks link stays hidden`,
        { policyIgnored: false },
      ),
      ok: false,
      refused: true,
    };
  }

  const removal = await removeMarkedLocalExclude(
    topLevel,
    ODD_TRACKED_EXCLUDE_MARKER,
    ODD_TRACKED_EXCLUDE_RULE,
    { runGit },
  );
  const candidates = await regularOddFiles(topLevel);
  const tracked = await trackedOddFiles(topLevel, runGit);
  const stageable: string[] = [];
  for (const rel of candidates) {
    if (tracked.has(rel)) {
      stageable.push(rel);
      continue;
    }
    const ignored = await runGit(topLevel, ["check-ignore", "-q", "--no-index", "--", rel], {
      allowFailure: true,
    });
    if (ignored.code === 1) stageable.push(rel);
    else if (ignored.code !== 0) {
      await restoreLocalExcludeContent(removal.excludePath, removal.contentBefore).catch(
        () => undefined,
      );
      return {
        ...resultBase(
          "on",
          status.state,
          `odd versioning could not be checked for staging: ${firstLine(ignored.stderr) || "git check-ignore failed"}; the local exclude rule was restored`,
          { policyIgnored: false },
        ),
        ok: false,
      };
    }
  }
  if (stageable.length > 0) {
    const added = await runGit(topLevel, ["add", "--", ...stageable], { allowFailure: true });
    if (added.code !== 0) {
      let restoredNote = "the local exclude rule was restored";
      try {
        await restoreLocalExcludeContent(removal.excludePath, removal.contentBefore);
      } catch {
        restoredNote = "the local exclude rule could not be restored; check info/exclude";
      }
      return {
        ...resultBase(
          "on",
          status.state,
          `odd versioning could not be enabled: ${firstLine(added.stderr) || "git add failed"}; ${restoredNote}`,
          { policyIgnored: false },
        ),
        ok: false,
      };
    }
  }
  return {
    ...resultBase(
      "on",
      "on",
      stageable.length > 0
        ? `versioning: on (staged ${stageable.length} file${stageable.length === 1 ? "" : "s"} under odd/)`
        : messageFor("on"),
      { policyIgnored: false },
    ),
    stagedFiles: stageable,
  };
}

/** Generic toggle seam: `enabled=true` is `on`, `false` is `off`. */
export async function setOddVersioningEnabled(
  cwd: string,
  enabled: boolean,
  options: OddTrackedOptions = {},
): Promise<OddTrackedResult> {
  return enabled ? enableOddVersioning(cwd, options) : disableOddVersioning(cwd, options);
}
