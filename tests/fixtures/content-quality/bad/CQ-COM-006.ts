export function parseTokens(input: string): string[] {
  // Delegates to `normalizeTokens` for the actual work.
  return input.split(",");
}
