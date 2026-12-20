// Retries are capped at three because the server resets idle connections.
export function fetchWithRetry(): number {
  return send(3);
}

declare function send(n: number): number;
