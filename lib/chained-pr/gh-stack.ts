/**
 * `gh stack` availability probe (S11).
 *
 * The `chained_pr` tool and this plugin's `chained-pr` skill require the
 * `gh stack` capability; when it is absent they must never load or be
 * exposed, and the superseded `gentle-ai-chained-pr` skill stays enabled.
 * Detection runs `gh stack --help` through a bounded synchronous spawn:
 * exit 0 means available; a missing binary, a spawn error, a timeout, or
 * any non-zero exit means unavailable. The verdict is cached for the
 * process lifetime so the probe runs at most once outside tests.
 *
 * Tests inject their verdict through {@link setGhStackProbeForTests} so unit
 * tests never spawn a real `gh`.
 */

import { spawnSync } from "node:child_process";

/** Timeout for the bounded availability probe, in milliseconds. */
export const GH_STACK_PROBE_TIMEOUT_MS = 5000;

/** A probe returning the availability verdict; throwing counts as unavailable. */
export type GhStackProbe = () => boolean;

let probeOverride: GhStackProbe | null = null;
let cachedAvailable: boolean | null = null;

/** Default probe: bounded synchronous `gh stack --help`, exit 0 = available. */
export function defaultGhStackProbe(): boolean {
  try {
    const result = spawnSync("gh", ["stack", "--help"], {
      timeout: GH_STACK_PROBE_TIMEOUT_MS,
      stdio: "ignore",
    });
    if (result.error !== undefined) return false;
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Whether `gh stack` is available in this process, probing once and caching
 * the verdict. A probe that throws (or a missing/erroring binary) reports
 * unavailable. Never throws.
 */
export function isGhStackAvailable(): boolean {
  try {
    if (cachedAvailable !== null) return cachedAvailable;
    const probe = probeOverride ?? defaultGhStackProbe;
    let available = false;
    try {
      available = probe() === true;
    } catch {
      available = false;
    }
    cachedAvailable = available;
    return cachedAvailable;
  } catch {
    return false;
  }
}

/**
 * Test seam: replace the probe (a function, a boolean verdict, or `null` to
 * restore the default probe) and clear the cached verdict so the next
 * {@link isGhStackAvailable} call re-probes.
 */
export function setGhStackProbeForTests(probe: GhStackProbe | boolean | null): void {
  probeOverride = probe === null ? null : typeof probe === "boolean" ? () => probe : probe;
  cachedAvailable = null;
}

/** Test seam: restore the default probe and clear the cached verdict. */
export function resetGhStackProbeForTests(): void {
  probeOverride = null;
  cachedAvailable = null;
}
