import { execFile } from "node:child_process";
import { GitError } from "./errors.ts";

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
 */
export function runGit(
  cwd: string,
  args: readonly string[],
  options: RunGitOptions = {},
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...(options.env ?? {}) };
    const child = execFile(
      "git",
      [...args],
      { cwd, env, encoding: "utf8", maxBuffer: MAX_BUFFER },
      (error, stdout, stderr) => {
        const stdoutText = stdout ?? "";
        const stderrText = stderr ?? "";
        if (!error) {
          resolve({ stdout: stdoutText, stderr: stderrText, code: 0 });
          return;
        }
        const code = typeof error.code === "number" ? error.code : -1;
        const result: GitResult = { stdout: stdoutText, stderr: stderrText, code };
        if (options.allowFailure) {
          resolve(result);
          return;
        }
        const detail = stderrText.trim().length > 0 ? stderrText.trim() : error.message;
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
      },
    );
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
