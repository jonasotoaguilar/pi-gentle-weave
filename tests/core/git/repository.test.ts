import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWorktree,
  GitError,
  readOrCreateRepoId,
  resolveRepository,
} from "../../../src/core/git/index.ts";
import { createHarness, git } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("resolveRepository", () => {
  it("resolves canonical paths for the primary checkout", async () => {
    const { repo } = await harness.repo();
    const info = await resolveRepository(repo);
    const canonicalRepo = await realpath(repo);
    expect(info.topLevel).toBe(canonicalRepo);
    expect(info.primaryPath).toBe(canonicalRepo);
    expect(info.commonDir).toBe(await realpath(join(repo, ".git")));
    expect(info.isLinkedWorktree).toBe(false);
  });

  it("reports the primary path and common dir from inside a linked worktree", async () => {
    const { root, repo } = await harness.repo();
    await git(repo, ["commit", "-qm", "base", "--allow-empty"]);
    const linked = join(root, "linked");
    await createWorktree({ repoPath: repo, path: linked, startPoint: "HEAD", branch: "wt" });

    const primary = await resolveRepository(repo);
    const info = await resolveRepository(linked);
    expect(info.topLevel).toBe(await realpath(linked));
    expect(info.primaryPath).toBe(primary.primaryPath);
    expect(info.commonDir).toBe(primary.commonDir);
    expect(info.isLinkedWorktree).toBe(true);
  });

  it("resolves the enclosing worktree from a nested directory", async () => {
    const { repo } = await harness.repo();
    const nested = join(repo, "some", "nested");
    await git(repo, ["config", "core.worktree", repo]);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(nested, { recursive: true });
    const info = await resolveRepository(nested);
    expect(info.topLevel).toBe(await realpath(repo));
    expect(info.isLinkedWorktree).toBe(false);
  });

  it("throws GitError outside a repository", async () => {
    const dir = await harness.tempDir("pi-ws-not-a-repo-");
    await expect(resolveRepository(dir)).rejects.toBeInstanceOf(GitError);
  });
});

describe("readOrCreateRepoId", () => {
  it("creates a UUID persisted in the common dir", async () => {
    const { repo } = await harness.repo();
    const { commonDir } = await resolveRepository(repo);
    const id = await readOrCreateRepoId(commonDir);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const markerPath = join(commonDir, "pi-workspaces", "repo-id");
    expect((await stat(markerPath)).isFile()).toBe(true);
    expect((await readFile(markerPath, "utf8")).trim()).toBe(id);
  });

  it("is stable across calls and linked worktrees", async () => {
    const { root, repo } = await harness.repo();
    await git(repo, ["commit", "-qm", "base", "--allow-empty"]);
    const primary = await resolveRepository(repo);
    const first = await readOrCreateRepoId(primary.commonDir);

    const linked = join(root, "linked");
    await createWorktree({ repoPath: repo, path: linked, startPoint: "HEAD", branch: "wt" });
    const linkedInfo = await resolveRepository(linked);

    expect(await readOrCreateRepoId(primary.commonDir)).toBe(first);
    expect(await readOrCreateRepoId(linkedInfo.commonDir)).toBe(first);
    expect(linkedInfo.commonDir).toBe(primary.commonDir);
  });

  it("does not derive identity from remotes or names", async () => {
    const { repo } = await harness.repo();
    const { commonDir } = await resolveRepository(repo);
    const before = await readOrCreateRepoId(commonDir);
    await git(repo, ["remote", "add", "origin", "https://example.com/some/name.git"]);
    const after = await readOrCreateRepoId(commonDir);
    expect(after).toBe(before);
    expect(after).not.toContain("example");
    expect(after).not.toContain("repo");
  });
});
