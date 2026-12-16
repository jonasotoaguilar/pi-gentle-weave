// @ts-nocheck
// The awaited git runner the ported ODD readers use. Every interactive path in
// this package runs through the package's own async runner; this wrapper keeps
// the source modules' `(bin, args, cwd) => Promise<{ status, stdout, stderr, error }>`
// seam while delegating the real `git` reads to `lib/git/runner.ts`.
import { execFile } from "node:child_process";
import { runGit } from "../git/runner.ts";

function runOtherAsync(bin, args, cwd, options) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd,
        env: { ...process.env, ...(options.env || {}) },
        encoding: "utf8",
        timeout: options.timeoutMs,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 0, stdout: stdout || "", stderr: stderr || "", error: null });
          return;
        }
        const code = typeof error.code === "number" ? error.code : null;
        resolve({
          status: code,
          stdout: stdout || "",
          stderr: stderr || "",
          error: String(error.message || error),
        });
      },
    );
  });
}

export async function runOddArgvAsync(bin, args, cwd, options = {}) {
  if (bin !== "git") return runOtherAsync(bin, args, cwd, options);
  try {
    const result = await runGit(cwd, args, {
      allowFailure: true,
      ...(options.env ? { env: options.env } : {}),
    });
    return { status: result.code, stdout: result.stdout, stderr: result.stderr, error: null };
  } catch (error) {
    return {
      status: null,
      stdout: "",
      stderr: error && error.message ? error.message : String(error),
      error: error && error.message ? error.message : String(error),
    };
  }
}
