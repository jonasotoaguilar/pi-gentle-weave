/**
 * Clamps a value into the supported range.
 * The lower bound must not exceed the upper bound.
 *
 * @param value - the number to clamp
 * @param lower - the smallest allowed value
 * @param upper - the largest allowed value
 * @returns the clamped value inside the range
 */
export function clampValue(value: number, lower: number, upper: number): number {
  return Math.min(Math.max(value, lower), upper);
}

/**
 * Sums a range of integers including both endpoints.
 * An empty range contributes zero to the total.
 *
 * @param start - the first integer in the range
 * @param end - the last integer in the range
 * @returns the total of every integer in the range
 */
export function sumRange(start: number, end: number): number {
  let total = 0;
  for (let current = start; current <= end; current++) total += current;
  return total;
}

/**
 * Scales a price by the current tax rate.
 * The rate is a fraction between zero and one.
 *
 * @param price - the net price before tax
 * @param rate - the fractional tax rate
 */
export function scalePrice(price: number, rate: number): number {
  return price * (1 + rate);
}
