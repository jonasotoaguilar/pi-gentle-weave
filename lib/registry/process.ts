import { readFileSync } from "node:fs";

/**
 * Start marker of a process, used to tell a live owner from a reused pid.
 *
 * On Linux this is the `starttime` field of `/proc/<pid>/stat` (jiffies since boot).
 * Returns null when the process is gone or the platform does not expose it.
 */
export function processStartMarker(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  // The command name may contain spaces and parentheses, so parse from the last ")".
  const end = stat.lastIndexOf(")");
  if (end < 0) return null;
  const fields = stat
    .slice(end + 2)
    .trim()
    .split(/\s+/);
  // field 22 of the stat line is starttime; after "comm, state" it is index 19.
  return fields[19] ?? null;
}

/** Whether a process with this pid currently exists. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A process we may not signal still exists.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Owner identity of a process: its pid plus a marker that survives pid reuse. */
export interface ProcessOwner {
  pid: number;
  startMarker: string | null;
}

/**
 * Whether a recorded owner is still the same live process.
 *
 * Liveness is verified through the operating system, never through elapsed time. A pid that
 * now belongs to a different process (start marker mismatch) counts as dead.
 */
export function isOwnerAlive(owner: ProcessOwner): boolean {
  if (!isProcessAlive(owner.pid)) return false;
  const marker = processStartMarker(owner.pid);
  if (owner.startMarker !== null && marker !== null && owner.startMarker !== marker) return false;
  return true;
}
