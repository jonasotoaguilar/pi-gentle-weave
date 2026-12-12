/**
 * Block the current thread.
 *
 * The registry is synchronous by design: lock acquisition and migration both wait in the caller
 * instead of yielding, so a caller never observes a half-finished acquisition.
 */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
