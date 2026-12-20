export function parseTokens(input: string): string[] {
  // Delegates to `normalizeTokens` for the actual work.
  // See src/old.ts for the previous layout.
  return input.split(",");
}
