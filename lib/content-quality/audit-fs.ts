/**
 * Filesystem and git adapter for the repo-wide comment audit: the only audit module
 * that touches disk or spawns processes. It walks the workspace root deterministically
 * (skip dirs, sorted entries, symlink confinement through realpath like `host-deps.ts`),
 * collects git metadata with a short timeout (failing open to `unknown`/`clean` outside a
 * repository), runs the pure audit core, and writes the report inside the root.
 */

import { execFileSync } from "node:child_process";
import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type AuditLimits,
  type AuditMetadata,
  type AuditResult,
  type AuditSummary,
  formatAuditReport,
  runCommentAudit,
  summarizeAudit,
} from "./audit.ts";
import { contentQualityDeps } from "./host-deps.ts";
import type { ContentQualityProfile } from "./policy/profile.ts";

export const DEFAULT_AUDIT_REPORT_PATH = ".pi/comments/audit.md";

const SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".pi",
  ".pi-worktrees",
  "vendor",
  "third_party",
  "target",
  ".next",
  "out",
  ".turbo",
]);

const GIT_TIMEOUT_MS = 3000;

export interface GitMetadata {
  commit: string;
  branch: string;
  dirty: boolean;
}

function isOutside(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function gitOutput(root: string, args: readonly string[]): string | null {
  try {
    const out = execFileSync("git", [...args], {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trimmed = out.trim();
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}

/**
 * Git metadata for `root`: full HEAD SHA, short branch name and dirtiness from
 * `status --porcelain`. Every failure (not a repo, no commits, git missing, timeout)
 * fails open to `unknown` for strings and `false` for dirty.
 */
export function gitMetadata(root: string): GitMetadata {
  const commit = gitOutput(root, ["rev-parse", "HEAD"]) ?? "unknown";
  const branch = gitOutput(root, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "unknown";
  let dirty = false;
  try {
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    dirty = status.trim() !== "";
  } catch {
    dirty = false;
  }
  return { commit, branch, dirty };
}

function realRootOf(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

/**
 * Resolve `candidate` (relative or absolute) inside `root`, rejecting lexical escapes and
 * any existing ancestor (or the target itself) whose realpath leaves the real root —
 * the same confinement `host-deps.ts` applies to reads. Returns the absolute target or
 * `null` when it escapes or is not a usable string.
 */
export function resolveInsideRoot(root: string, candidate: unknown): string | null {
  if (typeof candidate !== "string" || candidate === "") return null;
  const resolvedRoot = resolve(root);
  const target = isAbsolute(candidate) ? resolve(candidate) : resolve(resolvedRoot, candidate);
  if (isOutside(relative(resolvedRoot, target))) return null;
  const realRoot = realRootOf(resolvedRoot);
  let ancestor = target;
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) return null;
    ancestor = parent;
  }
  try {
    if (isOutside(relative(realRoot, realpathSync(ancestor)))) return null;
  } catch {
    return null;
  }
  return target;
}

function requireInsideRoot(root: string, candidate: string, label: string): string {
  const target = resolveInsideRoot(root, candidate);
  if (target === null) {
    throw new Error(`comments_audit ${label} escapes the workspace root: ${candidate}`);
  }
  return target;
}

function gitNonIgnoredFiles(root: string): Set<string> | null {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (top === "") return null;
    const realTop = realRootOf(top);
    const relRoot = relative(realTop, realRootOf(root));
    if (isOutside(relRoot)) return null;
    const prefix = relRoot === "" ? "" : `${toPosix(relRoot)}/`;
    const out = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: realTop,
        timeout: GIT_TIMEOUT_MS,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    const listed = new Set<string>();
    for (const entry of out.split("\0")) {
      if (entry === "") continue;
      if (prefix === "") listed.add(entry);
      else if (entry.startsWith(prefix)) listed.add(entry.slice(prefix.length));
    }
    return listed;
  } catch {
    return null;
  }
}

/**
 * Collect candidate files under `root` as sorted, root-relative POSIX paths. When `path`
 * is given it must resolve (through realpath) inside the root: a file yields itself, a
 * directory yields its walk. Skip dirs are pruned at any depth, symlinked directories are
 * never descended into, and symlinked files whose real target escapes the root are
 * skipped. Inside a git repository, files `.gitignore` excludes are left out (a tracked
 * file that matches the ignore rules stays listed, as in git); outside git or when git
 * cannot answer, the walk fails open without that filter. Throws when the filter escapes
 * the root or does not exist.
 */
export function collectAuditFiles(root: string, path?: string): string[] {
  const resolvedRoot = resolve(root);
  const realRoot = realRootOf(resolvedRoot);
  const listed = gitNonIgnoredFiles(resolvedRoot);
  const accepted = (absolute: string): string | null => {
    const rel = toPosix(relative(resolvedRoot, absolute));
    return listed !== null && !listed.has(rel) ? null : rel;
  };
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(absolute);
      } else if (entry.isFile()) {
        const rel = accepted(absolute);
        if (rel !== null) out.push(rel);
      } else if (entry.isSymbolicLink()) {
        // Never descend symlinked directories; a symlinked file counts only when its
        // real target is a regular file inside the root.
        let targetStat: ReturnType<typeof statSync>;
        let real: string;
        try {
          targetStat = statSync(absolute);
          real = realpathSync(absolute);
        } catch {
          continue;
        }
        if (!targetStat.isFile() || isOutside(relative(realRoot, real))) continue;
        const rel = accepted(absolute);
        if (rel !== null) out.push(rel);
      }
    }
  };

  if (path !== undefined && path !== "") {
    const target = requireInsideRoot(resolvedRoot, path, "path");
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(target);
    } catch {
      throw new Error(`comments_audit path does not exist inside the workspace: ${path}`);
    }
    if (stat.isDirectory()) {
      walk(target);
    } else {
      const rel = accepted(target);
      if (rel !== null) out.push(rel);
    }
  } else {
    walk(resolvedRoot);
  }
  out.sort();
  return [...new Set(out)];
}

/**
 * Write `markdown` to `out` (default `.pi/comments/audit.md`) confined inside `root`:
 * the directory is created, the text lands in a sibling temp file, and a rename publishes
 * it. Returns the root-relative POSIX report path. Throws when `out` escapes the root.
 */
export function writeAuditReport(root: string, out: string, markdown: string): string {
  const resolvedRoot = resolve(root);
  const target = requireInsideRoot(resolvedRoot, out, "out");
  const dir = dirname(target);
  // Re-check confinement after mkdir: a pre-existing symlinked ancestor must not let the
  // write land outside even though the lexical path was inside.
  mkdirSync(dir, { recursive: true });
  try {
    if (isOutside(relative(realRootOf(resolvedRoot), realpathSync(dir)))) {
      throw new Error(`comments_audit out escapes the workspace root: ${out}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("escapes")) throw error;
    throw new Error(`comments_audit out escapes the workspace root: ${out}`);
  }
  const tmp = join(dir, `.audit-${process.pid}.tmp`);
  writeFileSync(tmp, markdown, "utf8");
  renameSync(tmp, target);
  return toPosix(relative(resolvedRoot, target));
}

export interface FilesystemAuditInput {
  root: string;
  path?: string;
  out?: string;
  profile: ContentQualityProfile;
  limits?: AuditLimits;
  /** ISO timestamp override (tests); defaults to now. */
  now?: string;
}

export interface FilesystemAuditRun {
  result: AuditResult;
  reportPath: string;
  summary: AuditSummary;
}

/**
 * Walk `root` (optionally under `path`), run the pure audit with fs-backed deps, stamp
 * git metadata and the report, and write the Markdown report. Throws on an escaping
 * `path`/`out`; callers that must never throw (the tool) catch and summarize.
 */
export function runFilesystemCommentAudit(input: FilesystemAuditInput): FilesystemAuditRun {
  const root = resolve(input.root);
  const files = collectAuditFiles(root, input.path);
  const git = gitMetadata(root);
  const metadata: AuditMetadata = {
    now: input.now ?? new Date().toISOString(),
    commit: git.commit,
    branch: git.branch,
    dirty: git.dirty,
  };
  const result = runCommentAudit({
    files,
    profile: input.profile,
    metadata,
    deps: contentQualityDeps(root),
    ...(input.limits !== undefined ? { limits: input.limits } : {}),
  });
  const report = formatAuditReport(result);
  const reportPath = writeAuditReport(root, input.out ?? DEFAULT_AUDIT_REPORT_PATH, report);
  return { result, reportPath, summary: summarizeAudit(result, reportPath) };
}
