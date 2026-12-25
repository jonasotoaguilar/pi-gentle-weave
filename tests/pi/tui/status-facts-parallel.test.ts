import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ inFlight: 0, maxInFlight: 0, calls: 0 }));

vi.mock("../../../lib/git/runner.ts", () => ({
  runGit: async (_cwd: string, args: readonly string[]) => {
    state.calls += 1;
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    await new Promise((resolve) => setTimeout(resolve, 20));
    state.inFlight -= 1;
    const isAhead = args[0] === "rev-list";
    return {
      stdout: isAhead ? "3\n" : args[0] === "status" ? " M a.txt\0" : "",
      stderr: "",
      code: 0,
    };
  },
}));

import { statusFacts } from "../../../lib/git/status.ts";

beforeEach(() => {
  state.inFlight = 0;
  state.maxInFlight = 0;
  state.calls = 0;
});

describe("statusFacts", () => {
  it("runs the independent Git probes concurrently and combines their results", async () => {
    const facts = await statusFacts("/repo");

    expect(facts).toEqual({ dirty: true, untracked: false, conflicted: false, ahead: 3 });
    expect(state.calls).toBe(4);
    expect(state.maxInFlight).toBe(4);
  });
});
