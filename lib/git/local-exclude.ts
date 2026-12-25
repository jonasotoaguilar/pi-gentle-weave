import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { acquireLockFile } from "../registry/lock.ts";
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

/** UTF-8 bytes of a value expressed in the latin1 byte-string used for exclude contents. */
function utf8Bytes(value: string): string {
  return Buffer.from(value, "utf8").toString("latin1");
}

/**
 * Write `content` to a unique temp sibling and rename it over `path`, so readers never see a
 * partial file. An existing file keeps its mode: the rename would otherwise replace it with
 * the temp file's default permissions.
 */
async function writeFileAtomic(
  path: string,
  content: string | Buffer,
  encoding?: "latin1",
): Promise<void> {
  const tempPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await mkdir(dirname(path), { recursive: true });
  const existingMode = await stat(path)
    .then((info) => info.mode & 0o777)
    .catch(() => null);
  try {
    if (encoding === "latin1")
      await writeFile(tempPath, content as string, { encoding, flag: "wx" });
    else await writeFile(tempPath, content as Buffer, { flag: "wx" });
    if (existingMode !== null) await chmod(tempPath, existingMode);
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * In-process chain per exclude path, held before the lock file so concurrent callers in this
 * process never spin on a lock this same process owns (the lock-file acquire is synchronous).
 */
const localExcludeWriteChains = new Map<string, Promise<void>>();

/**
 * Run a read-modify-write of `excludePath` under an exclusive lock file next to it, released
 * in `finally`, so concurrent writers (other processes included) cannot lose each other's
 * rules between the read and the temp+rename write.
 */
async function withLocalExcludeLock<T>(excludePath: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dirname(excludePath), { recursive: true });
  const previous = localExcludeWriteChains.get(excludePath) ?? Promise.resolve();
  let releaseChain!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseChain = resolve;
  });
  const chained = previous.then(
    () => current,
    () => current,
  );
  localExcludeWriteChains.set(excludePath, chained);
  await previous.catch(() => undefined);
  let handle: ReturnType<typeof acquireLockFile>;
  try {
    handle = acquireLockFile(`${excludePath}.lock`);
  } catch (error) {
    releaseChain();
    if (localExcludeWriteChains.get(excludePath) === chained) {
      localExcludeWriteChains.delete(excludePath);
    }
    throw error;
  }
  try {
    return await fn();
  } finally {
    try {
      handle.release();
    } catch {
      // The lock file may already have been reclaimed; the write itself already finished.
    }
    releaseChain();
    if (localExcludeWriteChains.get(excludePath) === chained) {
      localExcludeWriteChains.delete(excludePath);
    }
  }
}

/** Restore a snapshot without acquiring the lock; the caller must already hold it. */
async function restoreLocalExcludeContentUnlocked(
  excludePath: string,
  snapshot: string | null,
): Promise<void> {
  if (snapshot === null) {
    await unlink(excludePath).catch(() => undefined);
    return;
  }
  await writeFileAtomic(excludePath, snapshot, "latin1");
}

/** Result of a locked read-modify-write of one exclude file. */
export interface LocalExcludeUpdate {
  contentBefore: string | null;
  written: boolean;
}

/** Wrap an exclude read failure so callers can keep their read-error diagnostic. */
export class LocalExcludeReadError extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "LocalExcludeReadError";
    this.cause = cause;
  }
}

/**
 * Read-modify-write `excludePath` under the exclude lock. `decide` receives the current content
 * and returns the next content, or `undefined` to leave the file untouched. Keeps concurrent
 * writers (including content-quality toggles) from losing each other's lines.
 */
export async function updateLocalExcludeContent(
  excludePath: string,
  decide: (current: string | null) => string | null | undefined,
): Promise<LocalExcludeUpdate> {
  return withLocalExcludeLock(excludePath, async () => {
    let contentBefore: string | null;
    try {
      contentBefore = await readLocalExcludeContent(excludePath);
    } catch (error) {
      throw new LocalExcludeReadError(error);
    }
    const next = decide(contentBefore);
    if (next === undefined) return { contentBefore, written: false };
    await restoreLocalExcludeContentUnlocked(excludePath, next);
    return { contentBefore, written: true };
  });
}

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
 * Whether Git actually hides `relativePath` (including negations in higher-precedence
 * ignore sources such as a committed `.gitignore`). A directory-only `rule` is also probed
 * with a trailing slash, which matches before the directory exists. Tracked paths are never
 * reported ignored by a plain `check-ignore`, so a `--no-index` match counts only when the
 * index really tracks something at/under the path.
 */
async function isHiddenByGit(
  cwd: string,
  relativePath: string,
  rule: string,
  runGit: LocalExcludeGitRunner,
): Promise<boolean> {
  const trimmed = relativePath.replace(/\/+$/, "");
  const candidates =
    rule.endsWith("/") && trimmed !== ""
      ? [...new Set([relativePath, `${trimmed}/`])]
      : [relativePath];
  for (const candidate of candidates) {
    const result = await runGit(cwd, ["check-ignore", "-q", "--", candidate], {
      allowFailure: true,
    });
    if (result.code === 0) return true;
  }
  for (const candidate of candidates) {
    const result = await runGit(cwd, ["check-ignore", "-q", "--no-index", "--", candidate], {
      allowFailure: true,
    });
    if (result.code !== 0) continue;
    const tracked = await runGit(cwd, ["ls-files", "--", candidate], { allowFailure: true });
    if (tracked.code === 0 && tracked.stdout.trim() !== "") return true;
  }
  return false;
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
 * not-ignored, which the once-only rule-presence check keeps idempotent). After appending (or
 * finding the rule already present) the path is re-verified as actually hidden: a higher-
 * precedence negation (e.g. a committed `.gitignore` `!/odd/`) overrides the local rule, so
 * the call fails closed through `makeError` and rolls back the write made by this call,
 * leaving every exclude file byte-identical to its pre-call snapshot. A pre-existing rule
 * this call did not write is never removed. The read-check-write runs under
 * {@link withLocalExcludeLock} (via the unlocked restore inside it), so writers serialize
 * instead of losing each other's rules.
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
  return withLocalExcludeLock(excludePath, async () => {
    let contentBefore: string | null = null;
    try {
      contentBefore = await readFile(excludePath, "latin1");
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    const existing = contentBefore ?? "";
    let outcome: EnsureLocalExcludeOutcome;
    let appended = false;
    if (existing.split("\n").some((line) => line.trim() === utf8Bytes(rule))) {
      outcome = "already-present";
    } else {
      const prefix = existing === "" || existing.endsWith("\n") ? "" : "\n";
      // Read-modify-write under the lock, via temp+rename: concurrent writers keep each
      // other's rules and an existing file keeps its mode (see writeFileAtomic). New lines
      // are UTF-8 bytes (carried as a latin1 byte-string) so non-ASCII dependency
      // names/rules stay byte-correct for Git.
      const next = `${existing}${prefix}${utf8Bytes(marker)}\n${utf8Bytes(rule)}\n`;
      await writeFileAtomic(excludePath, next, "latin1");
      outcome = "appended";
      appended = true;
    }
    if (!(await isHiddenByGit(cwd, relativePath, rule, runGit))) {
      if (appended) {
        await restoreLocalExcludeContentUnlocked(excludePath, contentBefore).catch(() => undefined);
      }
      throw makeError(
        `cannot hide ${subject}: git still reports ${relativePath} as not ignored after ensuring the local exclude rule; a project or global policy (for example a negation in .gitignore) may override it`,
      );
    }
    return outcome;
  });
}

// Marked-rule primitives shared by the shared-odd helper and `/odd-tracked`.
// A marked block is the marker comment line immediately followed by the
// rule line it labels (an exact adjacent pair). Both
// writers use these so the same `/odd/` rule is never duplicated or removed
// twice, and an unmarked hand-written rule is never treated as ours.

/** Whether `content` carries the marked block (a `marker` line immediately followed by its `rule` line). */
export function hasMarkedLocalExclude(content: string, marker: string, rule: string): boolean {
  return markedBlockAt(content, marker, rule) >= 0;
}

/** Index of the first exact adjacent marker+rule pair, or -1. An orphan marker is not a pair. */
function markedBlockAt(content: string, marker: string, rule: string): number {
  const lines = content.split("\n");
  for (let at = 0; at + 1 < lines.length; at += 1) {
    if (lines[at]?.trim() === marker && lines[at + 1]?.trim() === rule) return at;
  }
  return -1;
}

/**
 * `content` with only the exact paired block removed (the marker line and the
 * immediately following rule line). An orphan marker, and any unmarked rule
 * after it (hand-written user rules included), are left byte-identical.
 */
export function withoutMarkedLocalExclude(content: string, marker: string, rule: string): string {
  const markerAt = markedBlockAt(content, marker, rule);
  if (markerAt < 0) return content;
  const lines = content.split("\n");
  lines.splice(markerAt, 2);
  return lines.join("\n");
}

/** `content` with the marked block appended exactly once; unchanged when already present. */
export function withMarkedLocalExclude(content: string, marker: string, rule: string): string {
  if (hasMarkedLocalExclude(content, marker, rule)) return content;
  const prefix = content === "" || content.endsWith("\n") ? "" : "\n";
  return `${content}${prefix}${utf8Bytes(marker)}\n${utf8Bytes(rule)}\n`;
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
    return await readFile(excludePath, "latin1");
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

/** Restore an exclude file to a snapshot atomically (`null` snapshot removes a file the caller created). */
export async function restoreLocalExcludeContent(
  excludePath: string,
  snapshot: string | null,
): Promise<void> {
  await withLocalExcludeLock(excludePath, () =>
    restoreLocalExcludeContentUnlocked(excludePath, snapshot),
  );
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
  return withLocalExcludeLock(excludePath, async () => {
    const contentBefore = await readLocalExcludeContent(excludePath);
    const content = contentBefore ?? "";
    if (hasMarkedLocalExclude(content, marker, rule) && contentBefore !== null) {
      return { excludePath, contentBefore, appended: false };
    }
    // Read-modify-write under the lock, via temp+rename (writeFileAtomic keeps the mode).
    await writeFileAtomic(excludePath, withMarkedLocalExclude(content, marker, rule), "latin1");
    return { excludePath, contentBefore, appended: true };
  });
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
  return withLocalExcludeLock(excludePath, async () => {
    const contentBefore = await readLocalExcludeContent(excludePath);
    if (contentBefore === null || !hasMarkedLocalExclude(contentBefore, marker, rule)) {
      return { excludePath, contentBefore, removed: false };
    }
    await writeFileAtomic(
      excludePath,
      withoutMarkedLocalExclude(contentBefore, marker, rule),
      "latin1",
    );
    return { excludePath, contentBefore, removed: true };
  });
}
