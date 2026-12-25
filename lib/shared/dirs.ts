import { homedir } from "node:os";
import { join } from "node:path";

/** A trimmed environment value, or null when unset or blank. */
export function trimmedEnvValue(
  env: Record<string, string | undefined>,
  name: string,
): string | null {
  const value = env[name];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Pi's agent config directory: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function resolveAgentDir(env: Record<string, string | undefined> = process.env): string {
  return trimmedEnvValue(env, "PI_CODING_AGENT_DIR") ?? join(homedir(), ".pi", "agent");
}

/**
 * Durable state directory used by locks, leases and the registry when a caller does not
 * provide explicit paths: `PI_WORKSPACES_STATE_DIR`, else `~/.pi/workspaces`.
 */
export function resolveStateDir(env: Record<string, string | undefined> = process.env): string {
  return trimmedEnvValue(env, "PI_WORKSPACES_STATE_DIR") ?? join(homedir(), ".pi", "workspaces");
}
