/** Errors raised by the Git layer. */

export interface GitErrorDetails {
  args: readonly string[];
  /** Process exit code, or -1 when the command could not be spawned. */
  code: number;
  stdout: string;
  stderr: string;
  cwd: string;
}

/** A git command failed (or the Git layer could not satisfy a Git precondition). */
export class GitError extends Error {
  readonly args: readonly string[];
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cwd: string;

  constructor(message: string, details: GitErrorDetails) {
    super(message);
    this.name = "GitError";
    this.args = details.args;
    this.code = details.code;
    this.stdout = details.stdout;
    this.stderr = details.stderr;
    this.cwd = details.cwd;
  }
}

export type UnsupportedContentKind = "submodule" | "lfs";

/** Content that a captured tree cannot represent without losing data. */
export class UnsupportedContentError extends Error {
  readonly kind: UnsupportedContentKind;
  readonly paths: string[];

  constructor(kind: UnsupportedContentKind, paths: string[]) {
    const label = kind === "lfs" ? "Git LFS" : "submodule";
    super(`Cannot capture ${label} content without losing data: ${paths.join(", ")}`);
    this.name = "UnsupportedContentError";
    this.kind = kind;
    this.paths = [...paths];
  }
}
