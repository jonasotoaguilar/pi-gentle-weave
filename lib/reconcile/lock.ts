/**
 * Asynchronous wrapper around the registry's synchronous, cross-process parent lock.
 *
 * `acquireParentLock` blocks the thread with `Atomics.wait`, which would deadlock a second
 * integration in the same process while the first is awaiting git. Polling a zero-timeout
 * acquisition keeps the event loop free and still rejects a lock whose owner is alive.
 */

import {
  acquireParentLock,
  type LockHandle,
  LockTimeoutError,
  parentLockPath,
} from "../registry/index.ts";

/** Default wait for a contested parent lock. */
export const DEFAULT_PARENT_LOCK_TIMEOUT_MS = 30_000;

const POLL_INTERVAL_MS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Acquire the per-parent reconciliation lock without blocking the event loop. */
export async function acquireParentLockAsync(
  lockDir: string,
  parentWorkspaceId: string,
  timeoutMs: number = DEFAULT_PARENT_LOCK_TIMEOUT_MS,
): Promise<LockHandle> {
  const path = parentLockPath(lockDir, parentWorkspaceId);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return acquireParentLock(lockDir, parentWorkspaceId, { timeoutMs: 0 });
    } catch (error) {
      if (!(error instanceof LockTimeoutError)) throw error;
      if (Date.now() >= deadline) throw new LockTimeoutError(path, timeoutMs);
      await sleep(POLL_INTERVAL_MS);
    }
  }
}

/** Run `fn` while holding the per-parent reconciliation lock. */
export async function withParentLock<T>(
  lockDir: string,
  parentWorkspaceId: string,
  timeoutMs: number | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const handle = await acquireParentLockAsync(lockDir, parentWorkspaceId, timeoutMs);
  try {
    return await fn();
  } finally {
    handle.release();
  }
}
