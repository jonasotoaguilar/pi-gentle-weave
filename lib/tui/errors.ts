/** Error-to-message helper; the manager shows recoverable errors instead of throwing them. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
