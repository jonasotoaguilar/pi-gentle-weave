import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isProcessAlive, processStartMarker } from "../../../src/core/registry/index.ts";
import { must, spawnFixture, writeFixture } from "./helpers.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-ws-process-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("process identity", () => {
  it("reports a start marker for the current process", () => {
    const marker = processStartMarker(process.pid);
    expect(marker).not.toBeNull();
    expect(must(marker)).toMatch(/^\d+$/);
    expect(processStartMarker(process.pid)).toBe(marker);
  });

  it("returns a marker that does not drift while the process lives", async () => {
    const first = processStartMarker(process.pid);
    // Burn CPU so a runtime counter such as utime would visibly change.
    const until = Date.now() + 30;
    while (Date.now() < until) {
      // spin
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(processStartMarker(process.pid)).toBe(first);
  });

  it("treats the current process as alive", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("detects a dead process and has no marker for it", async () => {
    const fixture = writeFixture(dir, "exit.mjs", "process.exit(0);\n");
    const child = spawnFixture(fixture, []);
    const pid = child.pid;
    await child.waitForExit();

    expect(isProcessAlive(pid)).toBe(false);
    expect(processStartMarker(pid)).toBeNull();
  });

  it("rejects invalid pids instead of guessing", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
    expect(processStartMarker(0)).toBeNull();
    expect(processStartMarker(999_999_999)).toBeNull();
  });
});
