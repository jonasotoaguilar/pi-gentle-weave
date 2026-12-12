import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Durable state directory used by locks, leases and the registry when a caller does not
 * provide explicit paths. Overridable through `PI_WORKSPACES_STATE_DIR`.
 */
export function defaultStateDir(): string {
  const override = process.env.PI_WORKSPACES_STATE_DIR;
  if (override !== undefined && override !== "") return override;
  return join(homedir(), ".pi", "workspaces");
}

/** Default SQLite registry path inside the state directory. */
export function defaultRegistryPath(): string {
  return join(defaultStateDir(), "registry.db");
}
