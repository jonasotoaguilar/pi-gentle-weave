import { describe, expect, it, vi } from "vitest";
import {
  COMMIT_HARD_LIMIT,
  COMMIT_REMINDER_THRESHOLD,
  commitReminderText,
  commitRepoDir,
  commitSizeReminder,
  isGitCommitCommand,
  LOCK_FILE_BASENAMES,
  parseCommitNumstat,
  readHeadCommitLines,
  shouldRemindCommit,
} from "../../../lib/git/commit-size.ts";

describe("constants", () => {
  it("pins the 400/800 limits and the lock file basenames", () => {
    expect(COMMIT_REMINDER_THRESHOLD).toBe(400);
    expect(COMMIT_HARD_LIMIT).toBe(800);
    expect([...LOCK_FILE_BASENAMES].sort()).toEqual([
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ]);
  });
});

describe("isGitCommitCommand", () => {
  const cases: Array<[string, boolean]> = [
    ["git commit -m fix", true],
    ["git commit", true],
    ["git commit --amend -m fix", true],
    ["git -C repo commit -m fix", true],
    ["git -C repo -c core.pager=cat commit -m fix", true],
    ["git --no-pager commit -m fix", true],
    ["git --git-dir=.git commit -m fix", true],
    ["git --git-dir .git commit -m fix", true],
    ["git -c user.name=x commit -m fix", true],
    ["FOO=bar git commit -m fix", true],
    ["FOO=bar BAZ=qux git commit", true],
    ["git status && git commit -m fix", true],
    ["git status; git commit -m fix", true],
    ["echo hi | git commit -m fix", true],
    ["git log | cat && git commit -m fix", true],
    ["git commit -m fix\ngit status", true],
    ["git commit -m 'a; b && c'", true],
    ['git commit -m "a | b"', true],
    ["git commit --dry-run", false],
    ["git commit --dry-run -m fix", false],
    ["git status", false],
    ["git log --grep=commit", false],
    ["git commitx", false],
    ["git commits", false],
    ["git add . && git status", false],
    ["echo git commit", false],
    ["mygit commit", false],
    ["git", false],
    ["git -C repo status", false],
    ["npm test", false],
    ["", false],
    ["git commit --dry-run && git commit -m real", true],
    ["git commit -m x; git commit --dry-run", true],
  ];
  it.each(cases)("isGitCommitCommand(%j) === %s", (command, expected) => {
    expect(isGitCommitCommand(command)).toBe(expected);
  });
});

describe("parseCommitNumstat", () => {
  it("sums added+deleted across lines", () => {
    expect(parseCommitNumstat("10\t5\tsrc/a.ts\n3\t2\tsrc/b.ts\n")).toBe(20);
    expect(parseCommitNumstat("")).toBe(0);
    expect(parseCommitNumstat("\n\n0\t0\tx\n")).toBe(0);
  });

  it("counts binary files as 0", () => {
    expect(parseCommitNumstat("-\t-\timg/logo.png\n4\t1\tcode.ts\n")).toBe(5);
  });

  it("excludes every lock file basename at any depth", () => {
    const text = [
      "100\t100\tpnpm-lock.yaml",
      "50\t50\tsub/package-lock.json",
      "10\t10\tyarn.lock",
      "5\t5\tbun.lock",
      "5\t5\tbun.lockb",
      "7\t3\treal.ts",
    ].join("\n");
    expect(parseCommitNumstat(text)).toBe(10);
  });

  it("does not exclude lookalike names and skips malformed lines", () => {
    expect(parseCommitNumstat("1\t1\tmy-pnpm-lock.yaml\n")).toBe(2);
    expect(parseCommitNumstat("garbage line\n1\t2\ta.ts\n")).toBe(3);
    expect(parseCommitNumstat("x\ty\tb.ts\n")).toBe(0);
  });
});

describe("threshold and reminder text", () => {
  it("reminds strictly above 400 lines", () => {
    expect(shouldRemindCommit(0)).toBe(false);
    expect(shouldRemindCommit(400)).toBe(false);
    expect(shouldRemindCommit(401)).toBe(true);
    expect(shouldRemindCommit(800)).toBe(true);
    expect(shouldRemindCommit(Number.NaN)).toBe(false);
  });

  it("uses the exact reminder sentence naming the count and the threshold", () => {
    expect(commitReminderText(401)).toBe(
      "Commit size reminder: this commit changed 401 authored lines. Split the next commit so each stays at most 400 authored lines (hard maximum 800).",
    );
    expect(commitReminderText(1234)).toContain("1234 authored lines");
  });

  it("returns null at or below the threshold", () => {
    expect(commitSizeReminder(400)).toBeNull();
    expect(commitSizeReminder(401)).toBe(commitReminderText(401));
  });
});

describe("commitRepoDir", () => {
  it("keeps the session cwd for a plain commit", () => {
    expect(commitRepoDir("git commit -m x", "/repo")).toBe("/repo");
  });

  it("follows cd before the commit", () => {
    expect(commitRepoDir("cd /other && git commit -m x", "/repo")).toBe("/other");
    expect(commitRepoDir("cd sub && git commit -m x", "/repo")).toBe("/repo/sub");
  });

  it("honours git -C before the commit, chained with earlier cds", () => {
    expect(commitRepoDir("git -C sub commit -m x", "/repo")).toBe("/repo/sub");
    expect(commitRepoDir("git -C/sub commit -m x", "/repo")).toBe("/sub");
    expect(commitRepoDir("cd /a && git -C b commit -m x", "/repo")).toBe("/a/b");
  });

  it("measures the last commit's repository, which is HEAD once the command finishes", () => {
    expect(commitRepoDir("cd /a && git commit -m x && cd /b && git commit -m y", "/repo")).toBe(
      "/b",
    );
  });
});

describe("readHeadCommitLines", () => {
  it("runs the exact git show command and parses stdout", async () => {
    const run = vi.fn(async () => ({
      stdout: "10\t5\ta.ts\n-\t-\tbin.dat\n",
      stderr: "",
      code: 0,
    }));
    await expect(readHeadCommitLines("/repo", run)).resolves.toBe(15);
    expect(run).toHaveBeenCalledWith("/repo", ["show", "--numstat", "--format=", "HEAD"], {
      allowFailure: true,
    });
  });

  it("returns null on a non-zero exit and never throws when the runner does", async () => {
    const failing = vi.fn(async () => ({ stdout: "", stderr: "nope", code: 128 }));
    await expect(readHeadCommitLines("/repo", failing)).resolves.toBeNull();

    const throwing = vi.fn(async () => {
      throw new Error("spawn failed");
    });
    await expect(readHeadCommitLines("/repo", throwing)).resolves.toBeNull();
  });
});
