import { appendFile, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { GitResult, RunGitOptions } from "./runner.ts";
import { runGit as defaultRunGit } from "./runner.ts";

/** Minimal Git runner shape, satisfied by {@link runGit} and lifecycle GitOps. */
export type LocalExcludeGitRunner = (
  cwd: string,
  args: readonly string[],
  options?: RunGitOptions,
) => Promise<GitResult>;

export interface EnsureLocalExcludeOptions {
  /** Git runner override (lifecycle env in wiring, real runner by default). */
  runGit?: LocalExcludeGitRunner | undefined;
  /** Labels the subject in failure messages, e.g. `shared odd`. */
  subject?: string;
  /** Builds the typed error for a failed check/resolution; defaults to a plain `Error`. */
  makeError?: (message: string) => Error;
}

/** Outcome of {@link ensureLocalExclude}. */
export type EnsureLocalExcludeOutcome = "already-ignored" | "already-present" | "appended";

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Whether `cwd` is inside a Git work tree. A failed Git call counts as not inside. */
export async function isInsideGitWorkTree(
  cwd: string,
  runGit: LocalExcludeGitRunner = defaultRunGit,
): Promise<boolean> {
  const result = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"], {
    allowFailure: true,
  });
  return result.code === 0 && result.stdout.trim() === "true";
}

/**
 * Ensure `relativePath` is ignored in the worktree at `cwd`, touching no exclude file when Git
 * already ignores it (project `.gitignore`, nested ignores, global/user `core.excludesFile`, or an
 * existing `info/exclude` rule — all honored by `git check-ignore -q`). Only when the path is not
 * ignored at all is the marked `rule` appended exactly once to the repository's common-dir
 * `info/exclude`, resolved through Git from `cwd` (a linked worktree resolves to the common dir),
 * never touching any tracked `.gitignore`. Ignore rules never affect tracked/versioned files.
 *
 * `check-ignore` exit 1 (not ignored) appends; exit 0 (ignored) is a no-op; any other exit is a
 * failure surfaced through `makeError` (tracked paths and paths behind symlinks can also report
 * not-ignored, which the once-only rule-presence check keeps idempotent).
 */
export async function ensureLocalExclude(
  cwd: string,
  relativePath: string,
  marker: string,
  rule: string,
  options: EnsureLocalExcludeOptions = {},
): Promise<EnsureLocalExcludeOutcome> {
  const runGit = options.runGit ?? defaultRunGit;
  const subject = options.subject ?? relativePath;
  const makeError = options.makeError ?? ((message: string) => new Error(message));

  const ignored = await runGit(cwd, ["check-ignore", "-q", "--", relativePath], {
    allowFailure: true,
  });
  if (ignored.code === 0) return "already-ignored";
  if (ignored.code !== 1) {
    throw makeError(
      `cannot check whether ${subject} is ignored: ${ignored.stderr.trim() || `git check-ignore exited ${ignored.code}`}`,
    );
  }
  const resolved = await runGit(
    cwd,
    ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
    { allowFailure: true },
  );
  const excludePath = resolved.stdout.trim();
  if (resolved.code !== 0 || excludePath === "") {
    throw makeError(
      `cannot resolve info/exclude for ${subject}: ${resolved.stderr.trim() || "empty result"}`,
    );
  }
  await mkdir(dirname(excludePath), { recursive: true });
  let existing = "";
  try {
    existing = await readFile(excludePath, "utf8");
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }
  if (existing.split("\n").some((line) => line.trim() === rule)) return "already-present";
  const prefix = existing === "" || existing.endsWith("\n") ? "" : "\n";
  await appendFile(excludePath, `${prefix}${marker}\n${rule}\n`);
  return "appended";
}

// ---------------------------------------------------------------------------
// Marked-rule primitives shared by the shared-odd helper and `/odd-tracked`.
// A marked block is the marker comment line immediately followed (allowing the
// rule to be the next non-marker line) by the rule line it labels. Both
// writers use these so the same `/odd/` rule is never duplicated or removed
// twice, and an unmarked hand-written rule is never treated as ours.
// ---------------------------------------------------------------------------

/** Whether `content` carries the marked block (`marker` line + following `rule` line). */
export function hasMarkedLocalExclude(content: string, marker: string, rule: string): boolean {
  const lines = content.split("\n");
  const markerAt = lines.findIndex((line) => line.trim() === marker);
  if (markerAt < 0) return false;
  return lines.slice(markerAt + 1).some((line) => line.trim() === rule);
}

/** `content` with the marked block removed (marker line and the first rule line after it). */
export function withoutMarkedLocalExclude(content: string, marker: string, rule: string): string {
  const lines = content.split("\n");
  const markerAt = lines.findIndex((line) => line.trim() === marker);
  if (markerAt < 0) return content;
  lines.splice(markerAt, 1);
  const ruleAt = lines.findIndex((line, at) => at >= markerAt && line.trim() === rule);
  if (ruleAt >= 0) lines.splice(ruleAt, 1);
  return lines.join("\n");
}

/** `content` with the marked block appended exactly once; unchanged when already present. */
export function withMarkedLocalExclude(content: string, marker: string, rule: string): string {
  if (hasMarkedLocalExclude(content, marker, rule)) return content;
  const prefix = content === "" || content.endsWith("\n") ? "" : "\n";
  return `${content}${prefix}${marker}\n${rule}\n`;
}

/** Resolve the common-dir `info/exclude` path through Git from `cwd` (linked worktrees included). */
export async function resolveLocalExcludePath(
  cwd: string,
  options: EnsureLocalExcludeOptions = {},
): Promise<string> {
  const runGit = options.runGit ?? defaultRunGit;
  const subject = options.subject ?? "local exclude";
  const makeError = options.makeError ?? ((message: string) => new Error(message));
  const resolved = await runGit(
    cwd,
    ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"],
    { allowFailure: true },
  );
  const excludePath = resolved.stdout.trim();
  if (resolved.code !== 0 || excludePath === "") {
    throw makeError(
      `cannot resolve info/exclude for ${subject}: ${resolved.stderr.trim() || "empty result"}`,
    );
  }
  return excludePath;
}

/** Read an exclude file; `null` when it does not exist yet. */
export async function readLocalExcludeContent(excludePath: string): Promise<string | null> {
  try {
    return await readFile(excludePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

/** Restore an exclude file to a snapshot (`null` snapshot removes a file the caller created). */
export async function restoreLocalExcludeContent(
  excludePath: string,
  snapshot: string | null,
): Promise<void> {
  if (snapshot === null) {
    await unlink(excludePath).catch(() => undefined);
    return;
  }
  await mkdir(dirname(excludePath), { recursive: true });
  await writeFile(excludePath, snapshot);
}

export interface MarkedLocalExcludeAppend {
  excludePath: string;
  /** Content before the append (`null` when the file did not exist). */
  contentBefore: string | null;
  appended: boolean;
}

/**
 * Append the marked block once, regardless of other ignore sources (unlike
 * {@link ensureLocalExclude}, which skips files Git already ignores): this is
 * the `/odd-tracked off` write, which records our local switch even when a
 * project/global policy already hides `odd/`.
 */
export async function appendMarkedLocalExclude(
  cwd: string,
  marker: string,
  rule: string,
  options: EnsureLocalExcludeOptions = {},
): Promise<MarkedLocalExcludeAppend> {
  const excludePath = await resolveLocalExcludePath(cwd, options);
  const contentBefore = await readLocalExcludeContent(excludePath);
  const content = contentBefore ?? "";
  if (hasMarkedLocalExclude(content, marker, rule) && contentBefore !== null) {
    return { excludePath, contentBefore, appended: false };
  }
  await mkdir(dirname(excludePath), { recursive: true });
  await writeFile(excludePath, withMarkedLocalExclude(content, marker, rule));
  return { excludePath, contentBefore, appended: true };
}

export interface MarkedLocalExcludeRemoval {
  excludePath: string;
  /** Content before the removal (`null` when the file did not exist). */
  contentBefore: string | null;
  removed: boolean;
}

/** Remove only our marked block from the common `info/exclude`; hand-written rules stay. */
export async function removeMarkedLocalExclude(
  cwd: string,
  marker: string,
  rule: string,
  options: EnsureLocalExcludeOptions = {},
): Promise<MarkedLocalExcludeRemoval> {
  const excludePath = await resolveLocalExcludePath(cwd, options);
  const contentBefore = await readLocalExcludeContent(excludePath);
  if (contentBefore === null || !hasMarkedLocalExclude(contentBefore, marker, rule)) {
    return { excludePath, contentBefore, removed: false };
  }
  await writeFile(excludePath, withoutMarkedLocalExclude(contentBefore, marker, rule));
  return { excludePath, contentBefore, removed: true };
}
