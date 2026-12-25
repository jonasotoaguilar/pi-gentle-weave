import { execFileSync } from "node:child_process";
import { GitError } from "./errors.ts";
import { DEFAULT_SYNC_GIT_TIMEOUT_MS } from "./runner.ts";
import { GIT_SAFETY_ARGS } from "./safety.ts";

export interface RunGitSyncOptions {
  /** Milliseconds before the command is killed and rejected with `GitError`. Defaults to 5_000. */
  timeoutMs?: number;
  /** Alias for `timeoutMs`. */
  timeout?: number;
  /** Environment entries merged over `process.env`. */
  env?: Record<string, string>;
  /** Maximum captured stdout/stderr size in bytes. */
  maxBuffer?: number;
}

const DEFAULT_MAX_BUFFER = 128 * 1024 * 1024;

/**
 * Run `git` synchronously in `cwd` with the safety `-c` overrides and return stdout.
 *
 * A spawn failure, a timeout, or a non-zero exit throws {@link GitError}; the numeric exit
 * status is carried on `GitError.code` (`-1` when no process ran or the deadline elapsed).
 * Callers that fail open or map statuses catch `GitError` and apply their own contract.
 */
export function runGitSync(
  cwd: string,
  args: readonly string[],
  options: RunGitSyncOptions = {},
): string {
  const timeoutMs = options.timeoutMs ?? options.timeout ?? DEFAULT_SYNC_GIT_TIMEOUT_MS;
  try {
    const out = execFileSync("git", [...GIT_SAFETY_ARGS, ...args], {
      cwd,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });
    return out;
  } catch (error) {
    const failure = error as {
      status?: number | null;
      code?: string | number;
      signal?: string | null;
      stdout?: string | Buffer | null;
      stderr?: string | Buffer | null;
      message?: string;
    };
    const stdout = failure.stdout ? String(failure.stdout) : "";
    const stderr = failure.stderr ? String(failure.stderr) : "";
    const timedOut =
      failure.code === "ETIMEDOUT" ||
      (typeof failure.message === "string" && /timed out/i.test(failure.message));
    if (timedOut) {
      throw new GitError(`git ${args.join(" ")} timed out after ${timeoutMs}ms: ${stderr.trim()}`, {
        args: [...args],
        code: -1,
        stdout,
        stderr,
        cwd,
      });
    }
    if (typeof failure.status === "number") {
      const detail = stderr.trim() || failure.message || `exit ${failure.status}`;
      throw new GitError(`git ${args.join(" ")} failed (exit ${failure.status}): ${detail}`, {
        args: [...args],
        code: failure.status,
        stdout,
        stderr,
        cwd,
      });
    }
    const detail =
      typeof failure.code === "string"
        ? `${failure.code}: ${failure.message ?? ""}`
        : (failure.message ?? String(error));
    throw new GitError(`git ${args.join(" ")} failed to run: ${detail}`, {
      args: [...args],
      code: -1,
      stdout,
      stderr,
      cwd,
    });
  }
}
