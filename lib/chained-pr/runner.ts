/**
 * Injectable process runner for the chained-PR orchestrator.
 *
 * The default runner executes `git`/`gh` with `child_process.execFile`
 * (argument arrays, no shell) and resolves with `{stdout, stderr, code}`
 * instead of throwing on non-zero exits, so orchestration can branch on
 * exit codes (e.g. `gh stack` exit 9 = stacked PRs disabled, exit 3 =
 * conflict). Tests mix real git with a fake gh through {@link ChainRunner}.
 * A call exceeding `timeoutMs` (default 120 s) or aborted through `signal`
 * rejects with `GitError` instead of resolving, because no exit code exists to branch on,
 * without waiting for the child's stdio to close.
 */

import { execFile } from "node:child_process";
import { GitError } from "../git/errors.ts";
import { DEFAULT_GIT_TIMEOUT_MS } from "../git/runner.ts";
import { GIT_SAFETY_ARGS } from "../git/safety.ts";

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Options for one chained-PR process call. */
export interface ChainRunOptions {
  /** Milliseconds before the command is killed and rejected with `GitError`. Defaults to 120_000. */
  timeoutMs?: number;
  /** Alias for `timeoutMs`. */
  timeout?: number;
  /** Aborts the command; an abort rejects with `GitError`. */
  signal?: AbortSignal;
}

export interface ChainRunner {
  git(
    args: readonly string[],
    cwd: string,
    env?: Record<string, string>,
    options?: ChainRunOptions,
  ): Promise<RunResult>;
  gh(args: readonly string[], cwd: string, options?: ChainRunOptions): Promise<RunResult>;
}

const MAX_BUFFER = 10 * 1024 * 1024;

function run(
  file: string,
  args: readonly string[],
  cwd: string,
  env?: Record<string, string>,
  options: ChainRunOptions = {},
): Promise<RunResult> {
  const timeoutMs = options.timeoutMs ?? options.timeout ?? DEFAULT_GIT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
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
    // Settle immediately: the execFile callback waits for stdio close, which a
    // pipe-retaining grandchild can delay long past the abort.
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
        new GitError(`${file} ${args.join(" ")} ${reason}: ${reason}`, {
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
    try {
      child = execFile(
        file,
        file === "git" ? [...GIT_SAFETY_ARGS, ...args] : [...args],
        {
          cwd,
          maxBuffer: MAX_BUFFER,
          timeout: timeoutMs,
          env: env ? { ...process.env, ...env } : process.env,
        },
        (error, stdout, stderr) => {
          if (settled) return;
          settled = true;
          cleanup();
          const out = String(stdout ?? "");
          const err = String(stderr ?? "");
          if (timedOut || aborted) {
            reject(
              new GitError(`${file} ${args.join(" ")} interrupted: ${err.trim()}`, {
                args: [...args],
                code: -1,
                stdout: out,
                stderr: err,
                cwd,
              }),
            );
            return;
          }
          if (!error) {
            resolve({ stdout: out, stderr: err, code: 0 });
            return;
          }
          const code = (error as { code?: unknown }).code;
          if (typeof code === "number") {
            resolve({ stdout: out, stderr: err, code });
          } else {
            // e.g. ENOENT (binary missing) or maxBuffer exceeded.
            resolve({
              stdout: out,
              stderr: err.trim().length > 0 ? err : error.message,
              code: 1,
            });
          }
        },
      );
    } catch (error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new GitError(
          `${file} ${args.join(" ")} failed to start: ${error instanceof Error ? error.message : String(error)}`,
          { args: [...args], code: -1, stdout: "", stderr: "", cwd },
        ),
      );
      return;
    }
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("error", () => undefined);
    child.stderr?.on("error", () => undefined);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      failInterrupted();
    }, timeoutMs);
    timer.unref?.();
  });
}

/** Default runner backed by real `git`/`gh` binaries. */
export const defaultChainRunner: ChainRunner = {
  git: (args, cwd, env, options) => run("git", args, cwd, env, options),
  gh: (args, cwd, options) => run("gh", args, cwd, undefined, options),
};

/** Create the default real-process runner. */
export function createDefaultRunner(): ChainRunner {
  return defaultChainRunner;
}
