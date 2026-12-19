/** Errors raised while provisioning a new workspace. */

export type ProvisionErrorCode =
  | "invalid-allowlist-entry"
  | "invalid-dependency-dir"
  | "symlink-escape"
  | "node-modules-reuse-invalid"
  | "git-exclude-failed";

/**
 * Provisioning rejected an input or a resource. Messages name the offending allowlist entry or
 * validation reason and never contain file contents.
 */
export class ProvisionError extends Error {
  readonly code: ProvisionErrorCode;
  /** Repository-relative allowlist entry that caused the rejection, when applicable. */
  readonly entry: string | null;
  /** Validation reasons (paths, lockfile names, schema facts), never file contents. */
  readonly reasons: readonly string[];

  constructor(
    code: ProvisionErrorCode,
    message: string,
    entry: string | null,
    reasons: string[] = [],
  ) {
    super(message);
    this.name = "ProvisionError";
    this.code = code;
    this.entry = entry;
    this.reasons = [...reasons];
  }
}
