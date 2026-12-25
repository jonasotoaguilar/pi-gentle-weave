/**
 * Injectable process runner for the chained-PR orchestrator.
 *
 * The default runner executes `git`/`gh` with `child_process.execFile`
 * (argument arrays, no shell) and resolves with `{stdout, stderr, code}`
 * instead of throwing on non-zero exits, so orchestration can branch on
 * exit codes (e.g. `gh stack` exit 9 = stacked PRs disabled, exit 3 =
 * conflict). Tests mix real git with a fake gh through {@link ChainRunner}.
 */

import { execFile } from "node:child_process";
import { GIT_SAFETY_ARGS } from "../git/safety.ts";

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface ChainRunner {
  git(args: readonly string[], cwd: string, env?: Record<string, string>): Promise<RunResult>;
  gh(args: readonly string[], cwd: string): Promise<RunResult>;
}

const MAX_BUFFER = 10 * 1024 * 1024;

function run(
  file: string,
  args: readonly string[],
  cwd: string,
  env?: Record<string, string>,
): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      file === "git" ? [...GIT_SAFETY_ARGS, ...args] : [...args],
      { cwd, maxBuffer: MAX_BUFFER, env: env ? { ...process.env, ...env } : process.env },
      (error, stdout, stderr) => {
        const out = String(stdout ?? "");
        const err = String(stderr ?? "");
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
  });
}

/** Default runner backed by real `git`/`gh` binaries. */
export const defaultChainRunner: ChainRunner = {
  git: (args, cwd, env) => run("git", args, cwd, env),
  gh: (args, cwd) => run("gh", args, cwd),
};

/** Create the default real-process runner. */
export function createDefaultRunner(): ChainRunner {
  return defaultChainRunner;
}
