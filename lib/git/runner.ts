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
}

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

const MAX_BUFFER = 128 * 1024 * 1024;

/**
 * Run `git` in `cwd` via `child_process.execFile` and capture stdout/stderr.
 * Throws `GitError` (carrying stderr) for a non-zero exit unless `allowFailure` is set.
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
    const env = { ...process.env, ...(options.env ?? {}) };
    const settle = (
      error: unknown,
      stdout: string | null | undefined,
      stderr: string | null | undefined,
    ): void => {
      const stdoutText = stdout ?? "";
      const stderrText = stderr ?? "";
      if (error === null || error === undefined) {
        resolve({ stdout: stdoutText, stderr: stderrText, code: 0 });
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
    let child: ReturnType<typeof execFile>;
    try {
      child = execFile(
        "git",
        [...GIT_SAFETY_ARGS, ...args],
        { cwd, env, encoding: "utf8", maxBuffer: MAX_BUFFER },
        (error, stdout, stderr) => settle(error, stdout, stderr),
      );
    } catch (error) {
      settle(error, null, null);
      return;
    }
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
