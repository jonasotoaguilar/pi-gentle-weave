import { existsSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureSnapshot,
  createWorktree,
  GitError,
  listWorktrees,
  materializeSnapshot,
  moveWorktree,
  readIdentityMarker,
  removeWorktree,
  resolveRepository,
  runGit,
  writeIdentityMarker,
} from "../../../lib/git/index.ts";
import { commitAll, createHarness, git, readText, writeFileAt } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("listWorktrees", () => {
  it("lists the primary checkout and a linked worktree with its admin dir", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const primary = await resolveRepository(repo);
    const linked = join(root, "linked");
    await createWorktree({ repoPath: repo, path: linked, startPoint: "HEAD", branch: "feature" });
    const canonicalLinked = await realpath(linked);

    const entries = await listWorktrees(repo);
    expect(entries).toHaveLength(2);
    const primaryEntry = entries[0];
    expect(primaryEntry).toBeDefined();
    expect(primaryEntry?.path).toBe(primary.topLevel);
    expect(primaryEntry?.branch).toBe("main");
    expect(primaryEntry?.adminDir).toBeNull();

    const linkedEntry = entries.find((entry) => entry.path === canonicalLinked);
    expect(linkedEntry).toBeDefined();
    expect(linkedEntry?.branch).toBe("feature");
    expect(linkedEntry?.detached).toBe(false);
    expect(linkedEntry?.adminDir).not.toBeNull();
    expect(existsSync(linkedEntry?.adminDir ?? "")).toBe(true);
    expect(linkedEntry?.adminDir?.startsWith(join(primary.commonDir, "worktrees"))).toBe(true);
  });

  it("preserves paths containing spaces and newlines", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const oddPath = join(root, "space dir\nwith newline");
    await createWorktree({ repoPath: repo, path: oddPath, startPoint: "HEAD", branch: "odd" });

    const entries = await listWorktrees(repo);
    const odd = entries.find((entry) => entry.branch === "odd");
    expect(odd?.path).toBe(await realpath(oddPath));
  });

  it("lists a worktree whose path was replaced by a file", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const path = join(root, "replaced-by-file");
    await createWorktree({ repoPath: repo, path, startPoint: "HEAD", branch: "replaced-by-file" });
    const canonicalPath = await realpath(path);
    await rm(path, { recursive: true, force: true });
    await writeFile(path, "not a directory\n", "utf8");

    const entries = await listWorktrees(repo);
    const entry = entries.find((candidate) => candidate.path === canonicalPath);
    expect(entry).toBeDefined();
    // Its administrative directory cannot be read through a file, so it is simply unknown.
    expect(entry?.adminDir).toBeNull();
  });

  it("reports detached, locked and prunable worktrees", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const detached = join(root, "detached");
    await createWorktree({ repoPath: repo, path: detached, startPoint: "HEAD", detach: true });

    const locked = join(root, "locked");
    await createWorktree({ repoPath: repo, path: locked, startPoint: "HEAD", branch: "locked-wt" });
    await git(repo, ["worktree", "lock", "--reason", "keep", locked]);

    const missing = join(root, "missing");
    await createWorktree({
      repoPath: repo,
      path: missing,
      startPoint: "HEAD",
      branch: "missing-wt",
    });
    const realRoot = await realpath(root);
    await rm(missing, { recursive: true, force: true });

    const canonicalDetached = await realpath(detached);
    const canonicalLocked = await realpath(locked);
    const entries = await listWorktrees(repo);
    const detachedEntry = entries.find((entry) => entry.path === canonicalDetached);
    expect(detachedEntry?.detached).toBe(true);
    expect(detachedEntry?.branch).toBeNull();

    const lockedEntry = entries.find((entry) => entry.path === canonicalLocked);
    expect(lockedEntry?.locked).toBe(true);

    const missingEntry = entries.find((entry) => entry.path === join(realRoot, "missing"));
    expect(missingEntry?.prunable).toBe(true);
  });
});

describe("createWorktree", () => {
  it("creates a branch worktree at the given start point", async () => {
    const { root, repo } = await harness.repo();
    const head = await commitAll(repo, "base");
    const path = join(root, "created");
    await createWorktree({ repoPath: repo, path, startPoint: head, branch: "created-branch" });

    expect((await git(path, ["rev-parse", "HEAD"])).trim()).toBe(head);
    expect((await git(path, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe("created-branch");
  });

  it("refuses an existing destination and does not overwrite it", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const path = join(root, "existing");
    await mkdir(path);
    await writeFile(join(path, "keep.txt"), "keep me");

    await expect(
      createWorktree({ repoPath: repo, path, startPoint: "HEAD", branch: "existing-branch" }),
    ).rejects.toThrow(/already exists|not an empty directory/i);
    expect(await readText(path, "keep.txt")).toBe("keep me");
  });

  it("never forces over an existing registered worktree", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const path = join(root, "registered");
    await createWorktree({ repoPath: repo, path, startPoint: "HEAD", branch: "registered" });
    const canonicalPath = await realpath(path);

    await expect(
      createWorktree({ repoPath: repo, path, startPoint: "HEAD", branch: "duplicate" }),
    ).rejects.toThrow();
    const entries = await listWorktrees(repo);
    expect(entries.filter((entry) => entry.path === canonicalPath)).toHaveLength(1);
  });

  it("creates a detached worktree when requested", async () => {
    const { root, repo } = await harness.repo();
    const head = await commitAll(repo, "base");
    const path = join(root, "detached-create");
    await createWorktree({ repoPath: repo, path, startPoint: head, detach: true });
    const canonicalPath = await realpath(path);

    const entries = await listWorktrees(repo);
    const entry = entries.find((candidate) => candidate.path === canonicalPath);
    expect(entry?.detached).toBe(true);
    expect(entry?.branch).toBeNull();
    expect(entry?.head).toBe(head);
  });
});

describe("removeWorktree", () => {
  it("removes a clean worktree", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const path = join(root, "to-remove");
    await createWorktree({ repoPath: repo, path, startPoint: "HEAD", branch: "to-remove" });

    await removeWorktree(repo, path);
    expect(existsSync(path)).toBe(false);
    const entries = await listWorktrees(repo);
    expect(entries.some((entry) => entry.branch === "to-remove")).toBe(false);
  });

  it("fails without force when the worktree is dirty", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const path = join(root, "dirty");
    await createWorktree({ repoPath: repo, path, startPoint: "HEAD", branch: "dirty" });
    await writeFileAt(path, "README.md", "dirty change\n");

    await expect(removeWorktree(repo, path)).rejects.toThrow();
    expect(existsSync(path)).toBe(true);
    const entries = await listWorktrees(repo);
    expect(entries.some((entry) => entry.branch === "dirty")).toBe(true);
  });
});

describe("moveWorktree", () => {
  it("moves the worktree to a new path", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const from = join(root, "move-from");
    const to = join(root, "move-to");
    await createWorktree({ repoPath: repo, path: from, startPoint: "HEAD", branch: "moving" });

    await moveWorktree(repo, from, to);
    expect(existsSync(from)).toBe(false);
    expect(existsSync(to)).toBe(true);
    const canonicalTo = await realpath(to);
    const entries = await listWorktrees(repo);
    expect(entries.some((entry) => entry.path === canonicalTo && entry.branch === "moving")).toBe(
      true,
    );
  });
});

describe("identity markers", () => {
  it("writes and reads a workspace identity in the worktree admin dir", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const path = join(root, "marker");
    await createWorktree({ repoPath: repo, path, startPoint: "HEAD", branch: "marker" });
    const canonicalPath = await realpath(path);
    const adminDir = (await listWorktrees(repo)).find(
      (entry) => entry.path === canonicalPath,
    )?.adminDir;
    expect(adminDir).toBeDefined();
    if (!adminDir) throw new Error("missing admin dir");

    await writeIdentityMarker(adminDir, "workspace-123");
    expect(await readIdentityMarker(adminDir)).toBe("workspace-123");
    expect(await git(path, ["status", "--porcelain"])).toBe("");

    await writeIdentityMarker(adminDir, "workspace-456");
    expect(await readIdentityMarker(adminDir)).toBe("workspace-456");
  });

  it("returns null when no marker exists", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const path = join(root, "no-marker");
    await createWorktree({ repoPath: repo, path, startPoint: "HEAD", branch: "no-marker" });
    const canonicalPath = await realpath(path);
    const adminDir = (await listWorktrees(repo)).find(
      (entry) => entry.path === canonicalPath,
    )?.adminDir;
    if (!adminDir) throw new Error("missing admin dir");
    expect(await readIdentityMarker(adminDir)).toBeNull();
  });
});

describe("materializeSnapshot", () => {
  it("creates a detached worktree at the snapshot commit", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "tracked.txt", "base\n");
    await commitAll(repo, "base");
    await writeFileAt(repo, "tracked.txt", "changed\n");

    const snapshot = await captureSnapshot(repo, { snapshotId: "materialize" });
    const path = join(root, "materialized");
    await materializeSnapshot({ repoPath: repo, commitHash: snapshot.commitHash, path });
    const canonicalPath = await realpath(path);

    expect((await git(path, ["rev-parse", "HEAD"])).trim()).toBe(snapshot.commitHash);
    expect(await readText(path, "tracked.txt")).toBe("changed\n");
    const entries = await listWorktrees(repo);
    const entry = entries.find((candidate) => candidate.path === canonicalPath);
    expect(entry?.detached).toBe(true);
  });

  it("refuses to materialize onto an existing path", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "a\n");
    await commitAll(repo, "base");
    const snapshot = await captureSnapshot(repo, { snapshotId: "materialize-existing" });
    const path = join(root, "already-there");
    await mkdir(path);
    await writeFile(join(path, "keep"), "keep");

    await expect(
      materializeSnapshot({ repoPath: repo, commitHash: snapshot.commitHash, path }),
    ).rejects.toThrow(/already exists|not an empty directory/i);
    expect(existsSync(join(path, "keep"))).toBe(true);
  });
});

describe("runGit", () => {
  it("reports a working directory that is not a directory as a typed Git error", async () => {
    const { root, repo } = await harness.repo();
    await commitAll(repo, "base");
    const cwd = join(root, "not-a-directory");
    await writeFile(cwd, "not a directory\n", "utf8");

    await expect(runGit(cwd, ["rev-parse", "--show-toplevel"])).rejects.toBeInstanceOf(GitError);
    const tolerated = await runGit(cwd, ["rev-parse", "--show-toplevel"], { allowFailure: true });
    expect(tolerated.code).not.toBe(0);
    expect(tolerated.code).toBe(-1);
  });
});
