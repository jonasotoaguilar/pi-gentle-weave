import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isGhStackAvailable,
  resetGhStackProbeForTests,
  setGhStackProbeForTests,
} from "../../../lib/chained-pr/gh-stack.ts";

afterEach(() => {
  resetGhStackProbeForTests();
});

describe("gh stack availability probe (S11)", () => {
  it("reports available when the probe returns true and caches it per process", () => {
    const probe = vi.fn(() => true);
    setGhStackProbeForTests(probe);
    expect(isGhStackAvailable()).toBe(true);
    expect(isGhStackAvailable()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("reports unavailable when the probe returns false and caches that too", () => {
    const probe = vi.fn(() => false);
    setGhStackProbeForTests(probe);
    expect(isGhStackAvailable()).toBe(false);
    expect(isGhStackAvailable()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("accepts a boolean seam value", () => {
    setGhStackProbeForTests(true);
    expect(isGhStackAvailable()).toBe(true);
    setGhStackProbeForTests(false);
    expect(isGhStackAvailable()).toBe(false);
  });

  it("is unavailable when the probe throws (error is fail-closed for availability)", () => {
    setGhStackProbeForTests(() => {
      throw new Error("spawn exploded");
    });
    expect(isGhStackAvailable()).toBe(false);
  });

  it("resetting the seam clears the cached verdict so the next probe runs again", () => {
    const first = vi.fn(() => true);
    setGhStackProbeForTests(first);
    expect(isGhStackAvailable()).toBe(true);
    expect(isGhStackAvailable()).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);

    const second = vi.fn(() => false);
    setGhStackProbeForTests(second);
    expect(isGhStackAvailable()).toBe(false);
    expect(second).toHaveBeenCalledTimes(1);

    resetGhStackProbeForTests();
    const third = vi.fn(() => true);
    setGhStackProbeForTests(third);
    expect(isGhStackAvailable()).toBe(true);
    expect(third).toHaveBeenCalledTimes(1);
  });

  it("clearing the seam with null re-probes instead of reusing the cached verdict", () => {
    const probe = vi.fn(() => true);
    setGhStackProbeForTests(probe);
    expect(isGhStackAvailable()).toBe(true);
    setGhStackProbeForTests(null);
    const replacement = vi.fn(() => false);
    setGhStackProbeForTests(replacement);
    expect(isGhStackAvailable()).toBe(false);
    expect(replacement).toHaveBeenCalledTimes(1);
  });
});
