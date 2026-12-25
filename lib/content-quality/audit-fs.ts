/**
 * Filesystem and git adapter for the repo-wide comment audit: the only audit module
 * that touches disk or spawns processes. It walks the workspace root deterministically
 * (skip dirs, sorted entries, symlink confinement through realpath like `host-deps.ts`),
 * collects git metadata with a short timeout (failing open to `unknown`/`clean` outside a
 * repository), runs the pure audit core, and writes the report inside the root.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { GIT_SAFETY_ARGS } from "../git/safety.ts";
import {
  type AuditLimits,
  type AuditMetadata,
  type AuditResult,
  type AuditSummary,
  formatAuditReport,
  runCommentAudit,
  summarizeAudit,
} from "./audit.ts";
import type { ChangedHunk } from "./extract/changes.ts";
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
    const out = execFileSync("git", [...GIT_SAFETY_ARGS, ...args], {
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
    const status = execFileSync("git", [...GIT_SAFETY_ARGS, "status", "--porcelain"], {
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
    const top = execFileSync("git", [...GIT_SAFETY_ARGS, "rev-parse", "--show-toplevel"], {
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
      [...GIT_SAFETY_ARGS, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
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
  const tmp = join(dir, `.audit-${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, markdown, { encoding: "utf8", flag: "wx" });
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temp file may never have been created or was already renamed away.
    }
    throw error;
  }
  return toPosix(relative(resolvedRoot, target));
}

export interface FilesystemAuditInput {
  root: string;
  path?: string;
  out?: string;
  /** Optional git ref: audit only files changed relative to it (working tree + untracked). */
  base?: string;
  profile: ContentQualityProfile;
  limits?: AuditLimits;
  /** ISO timestamp override (tests); defaults to now. */
  now?: string;
}

/** Run git at `root`, throwing a clear base-labelled error on failure (bounded timeout). */
function gitRequired(root: string, args: readonly string[], base: string): string {
  try {
    return execFileSync("git", [...GIT_SAFETY_ARGS, ...args], {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    throw new Error(
      `comments_audit base ${JSON.stringify(base)}: git command failed (${args.join(" ")}).`,
    );
  }
}

function validateBaseRef(base: string): void {
  if (base === "" || base.trim() !== base || /\s/.test(base) || base.startsWith("-")) {
    throw new Error(`comments_audit invalid base ref: ${JSON.stringify(base)}`);
  }
}

/** Repo top and root-relative prefix, for mapping repo-relative git paths onto `root`. */
function repoPrefix(root: string, base: string): { top: string; prefix: string } {
  const top = gitRequired(root, ["rev-parse", "--show-toplevel"], base).trim();
  if (top === "")
    throw new Error(`comments_audit base ${JSON.stringify(base)}: not a git repository.`);
  const realTop = realRootOf(top);
  const relRoot = relative(realTop, realRootOf(root));
  if (isOutside(relRoot)) {
    throw new Error(
      `comments_audit base ${JSON.stringify(base)}: workspace is outside the repository.`,
    );
  }
  return { top: realTop, prefix: relRoot === "" ? "" : `${toPosix(relRoot)}/` };
}

function stripPrefix(entry: string, prefix: string): string | null {
  if (prefix === "") return entry;
  return entry.startsWith(prefix) ? entry.slice(prefix.length) : null;
}

/** Changed files relative to `base`: tracked diff vs base, union untracked, root-relative. */
function changedFilesRelativeToBase(root: string, base: string): Set<string> {
  const { top, prefix } = repoPrefix(root, base);
  const changed = new Set<string>();
  const diffOut = gitRequired(top, ["diff", "--name-only", "-z", base], base);
  for (const entry of diffOut.split("\0")) {
    if (entry === "") continue;
    const rel = stripPrefix(entry, prefix);
    if (rel !== null && rel !== "") changed.add(rel);
  }
  const untrackedOut = gitRequired(top, ["ls-files", "--others", "--exclude-standard", "-z"], base);
  for (const entry of untrackedOut.split("\0")) {
    if (entry === "") continue;
    const rel = stripPrefix(entry, prefix);
    if (rel !== null && rel !== "") changed.add(rel);
  }
  return changed;
}

interface DiffHunkDraft {
  file: string;
  oldLines: string[];
  newLines: string[];
}

function flushDiffHunk(draft: DiffHunkDraft | null, out: ChangedHunk[]): void {
  if (draft === null || draft.file === "") return;
  if (draft.oldLines.length === 0 && draft.newLines.length === 0) return;
  const oldText = draft.oldLines.join("\n");
  const newText = draft.newLines.join("\n");
  out.push({ file: draft.file, added: newText, oldText, newText });
}

function diffPath(raw: string): string {
  let value = raw.trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  // Drop a trailing tab+timestamp git may append outside `--git` headers.
  value = value.split("\t")[0] ?? value;
  if (value === "/dev/null") return "";
  if (value.startsWith("b/")) return value.slice(2);
  if (value.startsWith("a/")) return value.slice(2);
  return value;
}

/** Parse `git diff --unified=20` output into hunks (context+added / context+removed); binary skipped. */
function parseDiffHunks(diffText: string, prefix: string): ChangedHunk[] {
  const hunks: ChangedHunk[] = [];
  let pendingFile = "";
  let currentFile = "";
  let binary = false;
  let draft: DiffHunkDraft | null = null;
  const flush = (): void => {
    if (!binary) flushDiffHunk(draft, hunks);
    draft = null;
  };
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      binary = false;
      currentFile = "";
      const parts = line.slice("diff --git ".length).trim().split(/\s+/);
      pendingFile = diffPath(parts[parts.length - 1] ?? "");
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      binary = true;
      continue;
    }
    if (line.startsWith("+++ ")) {
      flush();
      const target = diffPath(line.slice(4));
      currentFile = target !== "" ? target : pendingFile;
      continue;
    }
    if (line.startsWith("--- ")) continue;
    if (line.startsWith("@@")) {
      flush();
      if (currentFile === "" && pendingFile !== "") currentFile = pendingFile;
      const rel = stripPrefix(currentFile, prefix);
      draft = {
        file: rel ?? "",
        oldLines: [],
        newLines: [],
      };
      continue;
    }
    if (draft === null || binary) continue;
    if (line.startsWith("\\")) continue;
    const marker = line[0];
    const body = line.slice(1);
    if (marker === "+") draft.newLines.push(body);
    else if (marker === "-") draft.oldLines.push(body);
    else if (marker === " ") {
      draft.oldLines.push(body);
      draft.newLines.push(body);
    }
  }
  flush();
  return hunks.filter((hunk) => hunk.file !== "");
}

function collectDiffHunks(root: string, base: string): ChangedHunk[] {
  const { top, prefix } = repoPrefix(root, base);
  const diffText = gitRequired(
    top,
    ["diff", "--unified=20", "--no-color", "--no-ext-diff", base, "--"],
    base,
  );
  return parseDiffHunks(diffText, prefix);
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
  let files = collectAuditFiles(root, input.path);
  let hunks: ChangedHunk[] | undefined;
  if (input.base !== undefined) {
    validateBaseRef(input.base);
    // Verify the ref resolves to a commit before any file work or report write.
    try {
      execFileSync("git", [...GIT_SAFETY_ARGS, "rev-parse", "--verify", `${input.base}^{commit}`], {
        cwd: root,
        timeout: GIT_TIMEOUT_MS,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 32 * 1024 * 1024,
      });
    } catch {
      throw new Error(
        `comments_audit invalid base ref: ${JSON.stringify(input.base)} is not a commit in this repository.`,
      );
    }
    const changed = changedFilesRelativeToBase(root, input.base);
    files = files.filter((file) => changed.has(file));
    const collected = new Set(files);
    hunks = collectDiffHunks(root, input.base).filter((hunk) => collected.has(hunk.file));
  }
  const git = gitMetadata(root);
  const metadata: AuditMetadata = {
    now: input.now ?? new Date().toISOString(),
    commit: git.commit,
    branch: git.branch,
    dirty: git.dirty,
    ...(input.base !== undefined ? { base: input.base } : {}),
  };
  const result = runCommentAudit({
    files,
    profile: input.profile,
    metadata,
    deps: contentQualityDeps(root),
    ...(input.limits !== undefined ? { limits: input.limits } : {}),
    ...(hunks !== undefined ? { hunks } : {}),
  });
  const report = formatAuditReport(result);
  const reportPath = writeAuditReport(root, input.out ?? DEFAULT_AUDIT_REPORT_PATH, report);
  return { result, reportPath, summary: summarizeAudit(result, reportPath) };
}
