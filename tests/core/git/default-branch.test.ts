import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultBranchRef } from "../../../lib/git/index.ts";
import { testConfig } from "../lifecycle/helpers.ts";
import { commitAll, git, makeRepo, type TestRepo } from "./helpers.ts";

let h: TestRepo;

beforeEach(async () => {
  h = await makeRepo();
  await commitAll(h.repo, "base");
});

afterEach(async () => {
  await rm(h.root, { recursive: true, force: true });
});

describe("defaultBranchRef", () => {
  it("returns the configured baseRef when set, ahead of every Git probe", async () => {
    await git(h.repo, ["branch", "trunk"]);
    const config = testConfig({ naming: { baseRef: "trunk" } });

    expect(await defaultBranchRef(h.repo, config)).toBe("trunk");
    expect(await defaultBranchRef(h.repo, "pinned-ref")).toBe("pinned-ref");
  });

  it("returns the branch refs/remotes/origin/HEAD points to, ahead of local main", async () => {
    const head = (await git(h.repo, ["rev-parse", "HEAD"])).trim();
    await git(h.repo, ["update-ref", "refs/remotes/origin/trunk", head]);
    await git(h.repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);

    expect(await defaultBranchRef(h.repo)).toBe("origin/trunk");
    expect(await defaultBranchRef(h.repo, testConfig())).toBe("origin/trunk");
  });

  it("falls back to local main", async () => {
    expect(await defaultBranchRef(h.repo)).toBe("main");
  });

  it("falls back to local master when main is absent", async () => {
    await git(h.repo, ["branch", "-m", "main", "master"]);
    expect(await defaultBranchRef(h.repo)).toBe("master");
  });

  it("falls back to HEAD when neither main nor master exists", async () => {
    await git(h.repo, ["branch", "-m", "main", "dev"]);
    expect(await defaultBranchRef(h.repo)).toBe("HEAD");
  });

  it("re-probes after origin/HEAD changes, while a configured baseRef still wins", async () => {
    expect(await defaultBranchRef(h.repo)).toBe("main");

    const head = (await git(h.repo, ["rev-parse", "HEAD"])).trim();
    await git(h.repo, ["update-ref", "refs/remotes/origin/trunk", head]);
    await git(h.repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);

    expect(await defaultBranchRef(h.repo)).toBe("origin/trunk");
    expect(await defaultBranchRef(h.repo, "pinned-ref")).toBe("pinned-ref");
    expect(await defaultBranchRef(h.repo, testConfig({ naming: { baseRef: "trunk" } }))).toBe(
      "trunk",
    );
  });
});
