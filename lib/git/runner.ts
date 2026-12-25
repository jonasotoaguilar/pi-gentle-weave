import { execFile } from "node:child_process";
import { GitError } from "./errors.ts";
import { GIT_SAFETY_ARGS } from "./safety.ts";

export interface RunGitOptions {
  /** Data written to the command's stdin, then the stream is closed. */
  input?: string | Buffer;
  /** Environment entries merged over `process.env`. */
  env?: Record<string, string>;
  /** Resolve with a non-zero exit code instead of throwing. */
  allowFailure?: boolean;
  /** Milliseconds before the command is killed and rejected with `GitError`. Defaults to 120_000. */
  timeoutMs?: number;
  /** Alias for `timeoutMs`. */
  timeout?: number;
  /** Aborts the command; an abort rejects with `GitError`. */
  signal?: AbortSignal;
}

/** Default timeout for an async git call. */
export const DEFAULT_GIT_TIMEOUT_MS = 120_000;

/** Default timeout for a synchronous git call. */
export const DEFAULT_SYNC_GIT_TIMEOUT_MS = 5_000;

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

const MAX_BUFFER = 128 * 1024 * 1024;

/**
 * Run `git` in `cwd` via `child_process.execFile` and capture stdout/stderr.
 * Throws `GitError` (carrying stderr) for a non-zero exit unless `allowFailure` is set.
 * A call exceeding `timeoutMs` (default 120 s) or aborted through `signal` is killed and
 * rejected with `GitError` regardless of `allowFailure`, without waiting for the child's stdio
 * to close (a grandchild retaining the pipes must not delay the rejection); the synchronous
 * default `DEFAULT_SYNC_GIT_TIMEOUT_MS` belongs to `runGitSync` in `sync.ts`.
 *
 * A working directory that cannot be entered (missing, or a regular file in its place) makes
 * `spawn` fail before any Git command runs. That failure is reported as the same typed result a
 * non-zero exit gets, so a caller enumerating many paths handles one unusable path instead of an
 * exception none of them expects.
 */
export function runGit(
  cwd: string,
  args: readonly string[],
  options: RunGitOptions = {},
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? options.timeout ?? DEFAULT_GIT_TIMEOUT_MS;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let child: ReturnType<typeof execFile> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      aborted = true;
      failInterrupted();
    };
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    // Settle immediately instead of waiting for the execFile callback: that callback fires only
    // once stdio closes, which a pipe-retaining grandchild can delay indefinitely.
    const failInterrupted = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child?.kill();
      } catch {
        // The process may already have exited; the rejection stands.
      }
      const reason = aborted ? "aborted" : `timed out after ${timeoutMs}ms`;
      reject(
        new GitError(`git ${args.join(" ")} ${reason}: ${reason}`, {
          args: [...args],
          code: -1,
          stdout: "",
          stderr: "",
          cwd,
        }),
      );
    };
    if (options.signal?.aborted) {
      aborted = true;
      failInterrupted();
      return;
    }
    const env = { ...process.env, ...(options.env ?? {}) };
    const settle = (
      error: unknown,
      stdout: string | null | undefined,
      stderr: string | null | undefined,
    ): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdoutText = stdout ?? "";
      const stderrText = stderr ?? "";
      if (error === null || error === undefined) {
        resolve({ stdout: stdoutText, stderr: stderrText, code: 0 });
        return;
      }
      if (timedOut || aborted) {
        // Unreachable through the prompt interrupt above; kept as a typed guard.
        reject(
          new GitError(`git ${args.join(" ")} interrupted: ${stderrText.trim()}`, {
            args: [...args],
            code: -1,
            stdout: stdoutText,
            stderr: stderrText,
            cwd,
          }),
        );
        return;
      }
      const raw = error as { code?: unknown; message?: unknown };
      const code = typeof raw.code === "number" ? raw.code : -1;
      const result: GitResult = { stdout: stdoutText, stderr: stderrText, code };
      if (options.allowFailure) {
        resolve(result);
        return;
      }
      const reason = typeof raw.message === "string" ? raw.message : String(error);
      const detail = stderrText.trim().length > 0 ? stderrText.trim() : reason;
      const message = `git ${args.join(" ")} failed (exit ${code}): ${detail}`;
      reject(
        new GitError(message, {
          args: [...args],
          code,
          stdout: stdoutText,
          stderr: stderrText,
          cwd,
        }),
      );
    };
    try {
      child = execFile(
        "git",
        [...GIT_SAFETY_ARGS, ...args],
        { cwd, env, encoding: "utf8", maxBuffer: MAX_BUFFER, timeout: timeoutMs },
        (error, stdout, stderr) => settle(error, stdout, stderr),
      );
    } catch (error) {
      settle(error, null, null);
      return;
    }
    // A git that exits before reading stdin raises EPIPE on this stream; the command's exit is
    // already reported through the execFile callback, so the stream error is swallowed here.
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("error", () => undefined);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      failInterrupted();
    }, timeoutMs);
    timer.unref?.();
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    }
  });
}

/** Run `git` and return trimmed stdout. */
export async function git(
  cwd: string,
  args: readonly string[],
  options: RunGitOptions = {},
): Promise<string> {
  const result = await runGit(cwd, args, options);
  return result.stdout.trim();
}
