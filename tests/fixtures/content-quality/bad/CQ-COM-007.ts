/**
 * Returns the retry count for the active worker.
 */
export function retryCount(): number {
  // returns the retry count for the active worker
  return currentRetryCount;
}

declare const currentRetryCount: number;
