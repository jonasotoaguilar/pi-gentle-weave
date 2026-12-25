import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (String(args[0]).endsWith("pi-owner-token")) {
        throw Object.assign(new Error("EACCES: injected owner token failure"), { code: "EACCES" });
      }
      return actual.writeFile(...args);
    },
  };
});

let failBranchDelete = false;

vi.mock("../../../lib/git/runner.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/git/runner.ts")>();
  return {
    ...actual,
    runGit: async (
      cwd: string,
      args: readonly string[],
      options?: Parameters<typeof actual.runGit>[2],
    ) => {
      if (failBranchDelete && args[0] === "branch" && args[1] === "-D") {
        throw new Error("simulated branch cleanup timeout");
      }
      return actual.runGit(cwd, args, options);
    },
  };
});

import { createWorktree, listWorktrees } from "../../../lib/git/index.ts";
import { commitAll, createHarness, git } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  failBranchDelete = false;
  await harness.cleanup();
});

describe("createWorktree owner token recording", () => {
  it("removes the created worktree and branch when the owner token write fails", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const target = join(root, "token-fail");

    await expect(
      createWorktree({
        repoPath: repo,
        path: target,
        branch: "token-fail",
        startPoint: "HEAD",
        ownerToken: "attempt-1",
      }),
    ).rejects.toThrow(/EACCES/);

    expect((await listWorktrees(repo)).some(({ path }) => path === target)).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect((await git(repo, ["branch", "--list", "token-fail"])).trim()).toBe("");
  });

  it("keeps the original token-write error when branch cleanup also fails", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const target = join(root, "double-fail");
    failBranchDelete = true;

    await expect(
      createWorktree({
        repoPath: repo,
        path: target,
        branch: "double-fail",
        startPoint: "HEAD",
        ownerToken: "attempt-2",
      }),
    ).rejects.toThrow(/EACCES: injected owner token failure/);

    expect((await listWorktrees(repo)).some(({ path }) => path === target)).toBe(false);
    expect(existsSync(target)).toBe(false);
  });
});
