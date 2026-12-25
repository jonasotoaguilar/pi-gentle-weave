import { join } from "node:path";
import { resolveStateDir } from "../shared/dirs.ts";

/**
 * Durable state directory used by locks, leases and the registry when a caller does not
 * provide explicit paths. Overridable through `PI_WORKSPACES_STATE_DIR`.
 */
export function defaultStateDir(): string {
  return resolveStateDir();
}

/** Default SQLite registry path inside the state directory. */
export function defaultRegistryPath(): string {
  return join(defaultStateDir(), "registry.db");
}
