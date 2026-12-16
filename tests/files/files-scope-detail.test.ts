import { describe, expect, it } from "vitest";
import {
  countCell,
  LOCAL_MAIN,
  loadScopeDetail,
  orderScopes,
  parseAheadBehind,
  REMOTE_MAIN,
  scopeDetailLine,
} from "../../lib/files/files-scope-detail.ts";

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function scope(overrides: Record<string, unknown> = {}) {
  return { root: "/repo", label: "main", kind: "main", lastModifiedMs: 0, ...overrides };
}

describe("files-scope-detail", () => {
  it("orders main first and then worktrees by recency with stable ties", () => {
    const ordered = orderScopes([
      scope({ root: "/w/a", label: "a", kind: "worktree", lastModifiedMs: 300 }),
      scope({ root: "/w/b", label: "b", kind: "worktree", lastModifiedMs: 300 }),
      scope({ root: "/repo", label: "main", kind: "main", lastModifiedMs: 1 }),
      scope({ root: "/w/c", label: "c", kind: "worktree", lastModifiedMs: 500 }),
      scope({ root: "/w/d", label: "d", kind: "worktree" }),
    ]);
    expect(ordered.map((entry) => entry.label)).toEqual(["main", "c", "a", "b", "d"]);
    expect(orderScopes([])).toEqual([]);
    expect(orderScopes(null)).toEqual([]);
  });

  it("parses left-right counts and rejects anything else", () => {
    expect(parseAheadBehind("3\t2\n")).toEqual({ behind: 3, ahead: 2 });
    expect(parseAheadBehind("  12   7  ")).toEqual({ behind: 12, ahead: 7 });
    for (const value of ["", "2", "1 2 3", "-1 2", "1 -2", "a 2", "1 2x", "1.5 2"]) {
      expect(parseAheadBehind(value)).toBeUndefined();
    }
    expect(parseAheadBehind(null)).toBeUndefined();
  });

  it("paints the uncommitted count with a singular noun", () => {
    expect(countCell(1)).toBe("±1 file");
    expect(countCell(0)).toBe("±0 files");
    expect(countCell(7)).toBe("±7 files");
  });

  it("composes the scope line with subject, count, age ago, and one distance", () => {
    expect(
      scopeDetailLine(
        {
          lastCommitSubject: "add the scope step",
          changedFiles: 3,
          lastModifiedMs: NOW - 5 * MINUTE,
          ahead: 2,
          behind: 310,
          comparison: "main",
        },
        NOW,
      ),
    ).toBe("add the scope step · ±3 files · 5m ago · ↑2 main");
    expect(
      scopeDetailLine(
        {
          lastCommitSubject: "bump deps",
          changedFiles: 1,
          lastModifiedMs: NOW - 2 * HOUR,
          ahead: 0,
          behind: 4,
          comparison: REMOTE_MAIN,
        },
        NOW,
      ),
    ).toBe("bump deps · ±1 file · 2h ago · ↓4 origin/main");
    expect(LOCAL_MAIN).toBe("main");
    expect(REMOTE_MAIN).toBe("origin/main");
    expect(scopeDetailLine({ lastCommitSubject: "only a subject", changedFiles: 0 }, NOW)).toBe(
      "only a subject",
    );
    expect(scopeDetailLine({}, NOW)).toBe("");
    expect(scopeDetailLine(null, NOW)).toBe("");
  });

  it("loads the two fixed reads and degrades failures to absent fields", async () => {
    const calls: Array<{ args: string[]; options: unknown }> = [];
    const run = async (args: string[], options: unknown) => {
      calls.push({ args, options });
      if (args[0] === "rev-list") return { status: 0, stdout: "1\t2\n", stderr: "" };
      return { status: 0, stdout: "add the scope step\n\nbody\n", stderr: "" };
    };
    const detail = await loadScopeDetail({ run, cwd: "/w/a", comparison: "main" });
    expect(detail).toEqual({
      comparison: "main",
      ahead: 2,
      behind: 1,
      lastCommitSubject: "add the scope step",
    });
    expect(calls.map((call) => call.args)).toEqual([
      ["rev-list", "--left-right", "--count", "main...HEAD"],
      ["log", "-1", "--format=%s"],
    ]);
    expect(calls.map((call) => call.options)).toEqual([{ cwd: "/w/a" }, { cwd: "/w/a" }]);

    const failed = await loadScopeDetail({
      run: async () => ({ status: 1, stdout: "9\t9", stderr: "bad revision" }),
      cwd: "/w/a",
      comparison: "origin/main",
    });
    expect(failed).toEqual({ comparison: "origin/main" });

    const throwing = await loadScopeDetail({
      run: async () => {
        throw new Error("spawn failed");
      },
      cwd: "/w/a",
      comparison: "main",
    });
    expect(throwing).toEqual({ comparison: "main" });
    expect(await loadScopeDetail({ comparison: "main" })).toEqual({ comparison: "main" });
    expect(await loadScopeDetail()).toEqual({});
  });
});
