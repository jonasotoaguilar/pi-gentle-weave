/* Copyright 2024 Acme Corp. Licensed under the MIT License. */

/**
 * Adds two numbers and returns their sum.
 *
 * @param a - first addend
 * @param b - second addend
 * @returns the sum of both addends
 */
export function add(a: number, b: number): number {
  // Retries are capped at three because the server resets idle
  // connections after a timeout, so a fourth attempt would only fail.
  // Mirrors license-and-jsdoc.ts in this same fixture directory.
  return a + b;
}
