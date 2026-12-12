import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hasUniqueCommits, isIgnoredPath, statusFacts } from "../../../src/core/git/index.ts";
import { commitAll, createHarness, git, tryGit, writeFileAt } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("isIgnoredPath", () => {
  it("distinguishes ignored from tracked and untracked paths", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, ".gitignore", "*.log\nbuild/\n");
    await writeFileAt(repo, "tracked.txt", "tracked\n");
    await commitAll(repo, "base");

    expect(await isIgnoredPath(repo, "debug.log")).toBe(true);
    expect(await isIgnoredPath(repo, "build/output.js")).toBe(true);
    expect(await isIgnoredPath(repo, "tracked.txt")).toBe(false);
    expect(await isIgnoredPath(repo, "untracked.txt")).toBe(false);
  });
});

describe("statusFacts", () => {
  it("reports a clean worktree", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "a\n");
    await commitAll(repo, "base");
    expect(await statusFacts(repo)).toEqual({
      dirty: false,
      untracked: false,
      conflicted: false,
      ahead: 0,
    });
  });

  it("detects tracked modifications and untracked files separately", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "a\n");
    await commitAll(repo, "base");

    await writeFileAt(repo, "a.txt", "changed\n");
    let facts = await statusFacts(repo);
    expect(facts.dirty).toBe(true);
    expect(facts.untracked).toBe(false);

    await writeFileAt(repo, "new.txt", "new\n");
    facts = await statusFacts(repo);
    expect(facts.dirty).toBe(true);
    expect(facts.untracked).toBe(true);

    await git(repo, ["checkout", "--", "a.txt"]);
    facts = await statusFacts(repo);
    expect(facts.dirty).toBe(false);
    expect(facts.untracked).toBe(true);
  });

  it("detects conflicted worktrees", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "f.txt", "one\ntwo\nthree\n");
    const base = await commitAll(repo, "base");
    await git(repo, ["checkout", "-q", "-B", "other", base]);
    await writeFileAt(repo, "f.txt", "other\n");
    await commitAll(repo, "other");
    await git(repo, ["checkout", "-q", "main"]);
    await writeFileAt(repo, "f.txt", "main\n");
    await commitAll(repo, "main");
    await tryGit(repo, ["merge", "--no-edit", "other"]);

    const facts = await statusFacts(repo);
    expect(facts.conflicted).toBe(true);
  });

  it("counts commits ahead of the configured upstream", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "a\n");
    await commitAll(repo, "base");
    const remote = join(root, "remote.git");
    await git(root, ["init", "-q", "--bare", "-b", "main", remote]);
    await git(repo, ["remote", "add", "origin", remote]);
    await git(repo, ["push", "-q", "-u", "origin", "main"]);
    expect((await statusFacts(repo)).ahead).toBe(0);

    await writeFileAt(repo, "a.txt", "a2\n");
    await commitAll(repo, "ahead");
    expect((await statusFacts(repo)).ahead).toBe(1);
  });

  it("reports whether HEAD has commits not reachable from a ref", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "a\n");
    const base = await commitAll(repo, "base");
    expect(await hasUniqueCommits(repo, "HEAD")).toBe(false);
    expect(await hasUniqueCommits(repo, base)).toBe(false);

    await writeFileAt(repo, "a.txt", "a2\n");
    await commitAll(repo, "next");
    expect(await hasUniqueCommits(repo, base)).toBe(true);
  });
});
