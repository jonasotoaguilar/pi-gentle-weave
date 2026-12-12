import { afterEach, describe, expect, it } from "vitest";
import { mergeTrees } from "../../../src/core/git/index.ts";
import { commitAll, createHarness, git, readIndexBytes, writeFileAt } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

async function treeOf(repo: string, revision: string): Promise<string> {
  return (await git(repo, ["rev-parse", `${revision}^{tree}`])).trim();
}

async function commitOnBranch(
  repo: string,
  branch: string,
  startPoint: string,
  change: () => Promise<void>,
): Promise<string> {
  await git(repo, ["checkout", "-q", "-B", branch, startPoint]);
  await change();
  return commitAll(repo, branch);
}

describe("mergeTrees", () => {
  it("merges disjoint changes cleanly without touching the workspace", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "a\n");
    await writeFileAt(repo, "b.txt", "b\n");
    const base = await commitAll(repo, "base");
    const baseTree = await treeOf(repo, base);

    const ours = await commitOnBranch(repo, "ours", base, async () => {
      await writeFileAt(repo, "a.txt", "a ours\n");
    });
    const theirs = await commitOnBranch(repo, "theirs", base, async () => {
      await writeFileAt(repo, "b.txt", "b theirs\n");
    });

    await git(repo, ["checkout", "-q", "main"]);
    await git(repo, ["status", "--porcelain"]);
    const indexBefore = await readIndexBytes(repo);
    const headBefore = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const statusBefore = await git(repo, ["status", "--porcelain"]);

    const result = await mergeTrees({
      repoPath: repo,
      base: baseTree,
      ours: await treeOf(repo, ours),
      theirs: await treeOf(repo, theirs),
    });

    expect(result.clean).toBe(true);
    expect(result.conflicts).toEqual([]);
    if (!result.treeHash) throw new Error("expected a merged tree");
    expect((await git(repo, ["cat-file", "-p", `${result.treeHash}:a.txt`])).trim()).toBe("a ours");
    expect((await git(repo, ["cat-file", "-p", `${result.treeHash}:b.txt`])).trim()).toBe(
      "b theirs",
    );

    expect((await readIndexBytes(repo)).equals(indexBefore)).toBe(true);
    expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(headBefore);
    expect(await git(repo, ["status", "--porcelain"])).toBe(statusBefore);
  });

  it("merges disjoint hunks in the same file cleanly", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "f.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
    const base = await commitAll(repo, "base");
    const baseTree = await treeOf(repo, base);

    const ours = await commitOnBranch(repo, "hunk-ours", base, async () => {
      await writeFileAt(repo, "f.txt", "ONE\ntwo\nthree\nfour\nfive\nsix\n");
    });
    const theirs = await commitOnBranch(repo, "hunk-theirs", base, async () => {
      await writeFileAt(repo, "f.txt", "one\ntwo\nthree\nfour\nfive\nSIX\n");
    });

    const result = await mergeTrees({
      repoPath: repo,
      base: baseTree,
      ours: await treeOf(repo, ours),
      theirs: await treeOf(repo, theirs),
    });
    expect(result.clean).toBe(true);
    if (!result.treeHash) throw new Error("expected a merged tree");
    const merged = await git(repo, ["cat-file", "-p", `${result.treeHash}:f.txt`]);
    expect(merged).toBe("ONE\ntwo\nthree\nfour\nfive\nSIX\n");
  });

  it("reports overlapping hunks as a conflict with the affected path", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "f.txt", "one\ntwo\nthree\n");
    const base = await commitAll(repo, "base");
    const baseTree = await treeOf(repo, base);

    const ours = await commitOnBranch(repo, "overlap-ours", base, async () => {
      await writeFileAt(repo, "f.txt", "OURS\ntwo\nthree\n");
    });
    const theirs = await commitOnBranch(repo, "overlap-theirs", base, async () => {
      await writeFileAt(repo, "f.txt", "THEIRS\ntwo\nthree\n");
    });

    const result = await mergeTrees({
      repoPath: repo,
      base: baseTree,
      ours: await treeOf(repo, ours),
      theirs: await treeOf(repo, theirs),
    });
    expect(result.clean).toBe(false);
    expect(result.treeHash).toBeNull();
    expect(result.conflicts).toContain("f.txt");
  });

  it("reports delete/modify as a conflict", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "f.txt", "one\ntwo\nthree\n");
    await writeFileAt(repo, "keep.txt", "keep\n");
    const base = await commitAll(repo, "base");
    const baseTree = await treeOf(repo, base);

    const ours = await commitOnBranch(repo, "delmod-ours", base, async () => {
      await writeFileAt(repo, "f.txt", "modified\n");
    });
    const theirs = await commitOnBranch(repo, "delmod-theirs", base, async () => {
      await git(repo, ["rm", "-q", "f.txt"]);
    });

    const result = await mergeTrees({
      repoPath: repo,
      base: baseTree,
      ours: await treeOf(repo, ours),
      theirs: await treeOf(repo, theirs),
    });
    expect(result.clean).toBe(false);
    expect(result.treeHash).toBeNull();
    expect(result.conflicts).toContain("f.txt");
  });
});
