import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isOwnerAlive, processStartMarker } from "./process.ts";
import { sleepSync } from "./sleep.ts";

/** Default wait for a contested lock. */
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

const POLL_INTERVAL_MS = 25;

/** Contents of a lock file: who holds it and which acquisition it represents. */
export interface LockInfo {
  pid: number;
  /** Process start marker, used to detect pid reuse. */
  startMarker: string | null;
  /** Random token identifying this acquisition; only its owner may release it. */
  token: string;
  acquiredAt: number;
}

export interface LockHandle {
  /** Absolute path of the lock file. */
  readonly path: string;
  readonly token: string;
  readonly info: LockInfo;
  /** Remove the lock if this handle still owns it. */
  release(): void;
  /** Run `fn` while holding the lock, always releasing afterwards. */
  withLock<T>(fn: () => T): T;
}

export interface LockOptions {
  /** How long to wait for a held lock before failing. Defaults to `DEFAULT_LOCK_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** Thrown when another live owner holds the lock for the whole timeout. */
export class LockTimeoutError extends Error {
  readonly path: string;
  readonly timeoutMs: number;

  constructor(path: string, timeoutMs: number) {
    super(`timed out after ${timeoutMs}ms waiting for lock ${path}`);
    this.name = "LockTimeoutError";
    this.path = path;
    this.timeoutMs = timeoutMs;
  }
}

/** Thrown when a handle tries to release a lock that no longer carries its token. */
export class LockOwnershipError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`lock ${path} is no longer owned by this handle`);
    this.name = "LockOwnershipError";
    this.path = path;
  }
}

type LockFileState =
  | { state: "missing" }
  | { state: "unreadable" }
  | { state: "held"; info: LockInfo };

function readLockFile(path: string): LockFileState {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "unreadable" };
  }
  const info = parseLockInfo(raw);
  return info === null ? { state: "unreadable" } : { state: "held", info };
}

/**
 * Parse a lock file, or return null when it does not describe a process.
 *
 * A file that parses as JSON but cannot name its owner is structurally corrupt: the caller treats
 * it as held, because it cannot be proven dead.
 */
function parseLockInfo(raw: string): LockInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const pid = record.pid;
  const token = record.token;
  const startMarker = record.startMarker;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  if (typeof token !== "string" || token.length === 0) return null;
  // An absent marker is unknown; a present one must be a usable start marker string.
  let marker: string | null;
  if (startMarker === undefined || startMarker === null) {
    marker = null;
  } else if (typeof startMarker === "string" && startMarker.length > 0) {
    marker = startMarker;
  } else {
    return null;
  }
  return {
    pid,
    startMarker: marker,
    token,
    acquiredAt: typeof record.acquiredAt === "number" ? record.acquiredAt : 0,
  };
}

/**
 * Move a dead owner's lock file aside.
 *
 * `renameSync` is atomic, but it moves whatever is at the path at that instant: another contender
 * may have reclaimed the stale file and created its own in between. The moved file is therefore
 * re-read and compared by token, and a file that belongs to a different acquisition is put back
 * untouched. Only the dead owner's own file is deleted, so an acquirer never takes ownership of a
 * lock file it did not create.
 */
function reclaimDeadLock(path: string, deadToken: string, token: string): void {
  const quarantine = `${path}.stale-${token}`;
  try {
    renameSync(path, quarantine);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const moved = readLockFile(quarantine);
  if (moved.state === "missing") return;
  if (moved.state !== "held" || moved.info.token !== deadToken) {
    restoreLockFile(quarantine, path);
    return;
  }
  try {
    unlinkSync(quarantine);
  } catch {
    // Leaving the quarantined file behind is harmless; it is never read as a live lock.
  }
}

/**
 * Put a quarantined lock file back without overwriting a newer lock.
 *
 * `link` fails with EEXIST instead of replacing, so a third contender that already created the lock
 * keeps it; the displaced file stays in quarantine rather than being destroyed.
 */
function restoreLockFile(quarantine: string, path: string): void {
  try {
    linkSync(quarantine, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOENT") return;
    throw error;
  }
  try {
    unlinkSync(quarantine);
  } catch {
    // The remaining hard link at `path` carries the same lock file either way.
  }
}

function createHandle(path: string, info: LockInfo): LockHandle {
  let released = false;
  return {
    path,
    token: info.token,
    info,
    release() {
      if (released) return;
      released = true;
      const current = readLockFile(path);
      if (current.state === "missing") return;
      if (current.state === "unreadable") throw new LockOwnershipError(path);
      if (current.info.token !== info.token) throw new LockOwnershipError(path);
      unlinkSync(path);
    },
    withLock<T>(fn: () => T): T {
      try {
        return fn();
      } finally {
        this.release();
      }
    },
  };
}

/**
 * Acquire an exclusive lock file.
 *
 * A held lock is only taken over when its owner process is verified dead, so a slow operation
 * never loses its lock to a timer.
 */
export function acquireLockFile(path: string, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS): LockHandle {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const info: LockInfo = {
    pid: process.pid,
    startMarker: processStartMarker(process.pid),
    token: randomUUID(),
    acquiredAt: Date.now(),
  };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let created = false;
    // Write the complete lock to a unique sibling first, then hard-link it into place: the
    // link either publishes the whole file or fails with EEXIST, so no reader can observe a
    // partially written lock at `path`.
    const tempPath = `${path}.tmp-${process.pid}-${info.token}`;
    try {
      writeFileSync(tempPath, JSON.stringify(info), { flag: "wx", mode: 0o600 });
      try {
        linkSync(tempPath, path);
        created = true;
      } finally {
        try {
          unlinkSync(tempPath);
        } catch {
          // A leftover sibling is never read as a lock; the linked file carries the same bytes.
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    if (created) {
      // Never hand out a handle whose file is already another acquisition's.
      const ours = readLockFile(path);
      if (ours.state === "held" && ours.info.token === info.token) return createHandle(path, info);
      if (Date.now() >= deadline) throw new LockTimeoutError(path, timeoutMs);
      sleepSync(POLL_INTERVAL_MS);
      continue;
    }

    const current = readLockFile(path);
    if (current.state === "missing") continue;
    if (current.state === "unreadable" || isOwnerAlive(current.info)) {
      // Without a verified-dead owner the lock stays held: unreadable is fail-closed.
      if (Date.now() >= deadline) throw new LockTimeoutError(path, timeoutMs);
      sleepSync(POLL_INTERVAL_MS);
      continue;
    }
    reclaimDeadLock(path, current.info.token, info.token);
  }
}

function sanitizeLockName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** Path of the per-repository registry lock. */
export function repoLockPath(lockDir: string, repositoryId: string): string {
  return join(lockDir, "locks", `repo-${sanitizeLockName(repositoryId)}.lock`);
}

/** Path of the per-parent-workspace reconciliation lock. */
export function parentLockPath(lockDir: string, workspaceId: string): string {
  return join(lockDir, "locks", `parent-${sanitizeLockName(workspaceId)}.lock`);
}

/** Serialise registry mutations for one repository across processes. */
export function acquireRepoLock(
  lockDir: string,
  repositoryId: string,
  options: LockOptions = {},
): LockHandle {
  return acquireLockFile(repoLockPath(lockDir, repositoryId), options.timeoutMs);
}

/** Serialise reconciliation for one parent workspace across processes. */
export function acquireParentLock(
  lockDir: string,
  workspaceId: string,
  options: LockOptions = {},
): LockHandle {
  return acquireLockFile(parentLockPath(lockDir, workspaceId), options.timeoutMs);
}
