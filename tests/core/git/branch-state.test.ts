import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearPrincipalBranchCache,
  primaryBranchFacts,
  readHeadBranch,
} from "../../../lib/git/branch-state.ts";
import { commitAll, createHarness, git } from "./helpers.ts";

describe("branch-state detector", () => {
  const harness = createHarness();

  afterEach(async () => {
    clearPrincipalBranchCache();
    await harness.cleanup();
  });

  it("reads the checked-out branch from .git/HEAD directly", async () => {
    const { repo } = await harness.repo();
    await commitAll(repo);
    expect(readHeadBranch(repo)).toBe("main");
    await git(repo, ["checkout", "-q", "-b", "fix/typo"]);
    expect(readHeadBranch(repo)).toBe("fix/typo");
  });

  it("returns null for detached HEAD, missing repositories and corrupt HEAD", async () => {
    const { repo } = await harness.repo();
    await commitAll(repo);
    await git(repo, ["checkout", "-q", "--detach"]);
    expect(readHeadBranch(repo)).toBeNull();
    const empty = await harness.tempDir();
    expect(readHeadBranch(empty)).toBeNull();
    await git(repo, ["checkout", "-q", "main"]);
    await writeFile(join(repo, ".git", "HEAD"), "not a ref\n");
    expect(readHeadBranch(repo)).toBeNull();
  });

  it("reads a linked worktree HEAD through its .git gitdir file while the primary stays main", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo);
    await git(repo, ["branch", "feature/wt"]);
    const worktree = join(root, "wt");
    await git(repo, ["worktree", "add", "-q", worktree, "feature/wt"]);
    expect(readHeadBranch(worktree)).toBe("feature/wt");
    expect(readHeadBranch(repo)).toBe("main");
  });

  it("keeps the principal branch cached while every call reflects the live HEAD", async () => {
    clearPrincipalBranchCache();
    const { repo } = await harness.repo();
    await commitAll(repo);
    expect(await primaryBranchFacts(repo, null)).toEqual({
      primaryBranch: "main",
      principalBranch: "main",
    });
    await git(repo, ["checkout", "-q", "-b", "fix/typo"]);
    expect(await primaryBranchFacts(repo, null)).toEqual({
      primaryBranch: "fix/typo",
      principalBranch: "main",
    });
    await git(repo, ["checkout", "-q", "main"]);
    expect(await primaryBranchFacts(repo, null)).toEqual({
      primaryBranch: "main",
      principalBranch: "main",
    });
  });

  it("resolves a configured principal branch through the same detector", async () => {
    clearPrincipalBranchCache();
    const { repo } = await harness.repo();
    await commitAll(repo);
    await git(repo, ["branch", "trunk"]);
    expect(await primaryBranchFacts(repo, { naming: { baseRef: "trunk" } })).toEqual({
      primaryBranch: "main",
      principalBranch: "trunk",
    });
  });

  it("treats malformed, unborn and detached HEADs as unknown", async () => {
    const { repo } = await harness.repo();
    await commitAll(repo);
    await git(repo, ["switch", "-q", "--orphan", "unborn-probe"]);
    expect(readHeadBranch(repo)).toBeNull();
    await git(repo, ["switch", "-q", "main"]);
    await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/bad branch\n");
    expect(readHeadBranch(repo)).toBeNull();
  });

  it("resolves symbolic branch aliases to the target branch and reads packed refs", async () => {
    const { repo } = await harness.repo();
    await commitAll(repo);
    await git(repo, ["symbolic-ref", "refs/heads/probe-alias", "refs/heads/main"]);
    await git(repo, ["symbolic-ref", "HEAD", "refs/heads/probe-alias"]);
    expect(readHeadBranch(repo)).toBe("main");
    await git(repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    await git(repo, ["pack-refs", "--all"]);
    expect(readHeadBranch(repo)).toBe("main");
  });

  it("stays cheap per call because it reads HEAD instead of spawning git", async () => {
    const { repo } = await harness.repo();
    await commitAll(repo);
    const started = performance.now();
    for (let index = 0; index < 2000; index += 1) readHeadBranch(repo);
    const elapsedMs = performance.now() - started;
    // Reading a tiny file 2000 times takes a few milliseconds; this catches an accidental
    // per-call git subprocess regression without flaking on loaded CI machines.
    expect(elapsedMs).toBeLessThan(500);
  });
});
