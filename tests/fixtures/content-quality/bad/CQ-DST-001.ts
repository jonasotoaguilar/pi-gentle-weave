/**
 * Returns how many tries were made before giving up.
 */
export function attemptCount(): number {
  const totalAttempts = readAttempts();
  return totalAttempts;
}

declare function readAttempts(): number;
