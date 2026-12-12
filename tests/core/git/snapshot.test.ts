import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureSnapshot,
  createWorktree,
  materializeSnapshot,
  UnsupportedContentError,
} from "../../../src/core/git/index.ts";
import {
  commitAll,
  createHarness,
  git,
  readIndexBytes,
  readText,
  tryGit,
  writeFileAt,
} from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("captureSnapshot invariants", () => {
  it("leaves index, HEAD, branch, stash and working files untouched", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "a\n");
    await writeFileAt(repo, "b.txt", "b\n");
    await writeFileAt(repo, "c.txt", "c\n");
    await commitAll(repo, "base");

    await writeFileAt(repo, "a.txt", "stashed\n");
    await git(repo, ["stash", "push", "-q", "-m", "keep"]);

    await writeFileAt(repo, "a.txt", "staged\n");
    await git(repo, ["add", "a.txt"]);
    await writeFileAt(repo, "b.txt", "unstaged\n");
    await rm(join(repo, "c.txt"));
    await writeFileAt(repo, "new.txt", "new\n");

    await git(repo, ["status", "--porcelain"]);
    const indexBefore = await readIndexBytes(repo);
    const headBefore = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const branchBefore = (await git(repo, ["symbolic-ref", "--short", "HEAD"])).trim();
    const stashBefore = await git(repo, ["stash", "list"]);
    const statusBefore = await git(repo, ["status", "--porcelain"]);
    const filesBefore = {
      a: await readFile(join(repo, "a.txt")),
      b: await readFile(join(repo, "b.txt")),
      new: await readFile(join(repo, "new.txt")),
    };

    const snapshot = await captureSnapshot(repo, { snapshotId: "invariants" });
    await materializeSnapshot({
      repoPath: repo,
      commitHash: snapshot.commitHash,
      path: join(root, "materialized"),
    });

    const indexAfter = await readIndexBytes(repo);
    expect(indexAfter.equals(indexBefore)).toBe(true);
    expect((await git(repo, ["rev-parse", "HEAD"])).trim()).toBe(headBefore);
    expect((await git(repo, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(branchBefore);
    expect(await git(repo, ["stash", "list"])).toBe(stashBefore);
    expect(await git(repo, ["status", "--porcelain"])).toBe(statusBefore);
    expect((await readFile(join(repo, "a.txt"))).equals(filesBefore.a)).toBe(true);
    expect((await readFile(join(repo, "b.txt"))).equals(filesBefore.b)).toBe(true);
    expect((await readFile(join(repo, "new.txt"))).equals(filesBefore.new)).toBe(true);
    expect((await git(repo, ["rev-parse", "refs/heads/main"])).trim()).toBe(headBefore);
  });

  it("pins the snapshot commit on a private ref and never on a user branch", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "base\n");
    await commitAll(repo, "base");
    await writeFileAt(repo, "a.txt", "changed\n");

    const snapshot = await captureSnapshot(repo, { snapshotId: "pinned" });
    expect((await git(repo, ["rev-parse", "refs/pi-workspaces/snapshots/pinned"])).trim()).toBe(
      snapshot.commitHash,
    );
    expect((await git(repo, ["rev-parse", `${snapshot.commitHash}^{tree}`])).trim()).toBe(
      snapshot.treeHash,
    );
    expect(snapshot.headRevision).toBe((await git(repo, ["rev-parse", "HEAD"])).trim());
    expect(
      await tryGit(repo, ["merge-base", "--is-ancestor", snapshot.commitHash, "HEAD"]),
    ).toBeNull();
    expect((await git(repo, ["rev-parse", "refs/heads/main"])).trim()).toBe(snapshot.headRevision);
  });
});

describe("captureSnapshot content", () => {
  it("captures staged, unstaged, untracked and deleted files", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "staged.txt", "base\n");
    await writeFileAt(repo, "unstaged.txt", "base\n");
    await writeFileAt(repo, "deleted-staged.txt", "base\n");
    await writeFileAt(repo, "deleted-unstaged.txt", "base\n");
    await writeFileAt(repo, "mixed.txt", "base\n");
    await commitAll(repo, "base");

    await writeFileAt(repo, "staged.txt", "staged content\n");
    await git(repo, ["add", "staged.txt"]);
    await writeFileAt(repo, "unstaged.txt", "unstaged content\n");
    await git(repo, ["rm", "-q", "deleted-staged.txt"]);
    await rm(join(repo, "deleted-unstaged.txt"));
    await writeFileAt(repo, "untracked.txt", "untracked content\n");
    await writeFileAt(repo, "mixed.txt", "staged then working\n");
    await git(repo, ["add", "mixed.txt"]);
    await writeFileAt(repo, "mixed.txt", "working content wins\n");

    const snapshot = await captureSnapshot(repo, { snapshotId: "content" });
    const path = join(root, "content-materialized");
    await materializeSnapshot({ repoPath: repo, commitHash: snapshot.commitHash, path });

    expect(await readText(path, "staged.txt")).toBe("staged content\n");
    expect(await readText(path, "unstaged.txt")).toBe("unstaged content\n");
    expect(await readText(path, "untracked.txt")).toBe("untracked content\n");
    expect(await readText(path, "mixed.txt")).toBe("working content wins\n");
    await expect(stat(join(path, "deleted-staged.txt"))).rejects.toThrow();
    await expect(stat(join(path, "deleted-unstaged.txt"))).rejects.toThrow();
  });

  it("excludes ignored files", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, ".gitignore", "*.log\nsecret-dir/\n");
    await writeFileAt(repo, "keep.txt", "keep\n");
    await commitAll(repo, "base");
    await writeFileAt(repo, "debug.log", "ignored\n");
    await mkdir(join(repo, "secret-dir"));
    await writeFile(join(repo, "secret-dir", "token.txt"), "ignored\n");

    const snapshot = await captureSnapshot(repo, { snapshotId: "ignored" });
    const tree = await git(repo, ["ls-tree", "-r", "--name-only", snapshot.commitHash]);
    expect(tree).toContain("keep.txt");
    expect(tree).not.toContain("debug.log");
    expect(tree).not.toContain("secret-dir");
  });

  it("honors explicit exclusions for untracked generated outputs", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "keep.txt", "keep\n");
    await commitAll(repo, "base");
    await writeFileAt(repo, "generated.txt", "generated\n");
    await writeFileAt(repo, "keep-generated.txt", "generated but kept\n");

    const snapshot = await captureSnapshot(repo, {
      snapshotId: "excluded",
      exclude: ["generated.txt"],
    });
    const tree = await git(repo, ["ls-tree", "-r", "--name-only", snapshot.commitHash]);
    expect(tree).toContain("keep.txt");
    expect(tree).toContain("keep-generated.txt");
    expect(tree.split("\n")).not.toContain("generated.txt");
  });
});

describe("captureSnapshot content fidelity", () => {
  it("preserves symlinks", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "target.txt", "target\n");
    await symlink("target.txt", join(repo, "link.txt"));
    await commitAll(repo, "base");

    const snapshot = await captureSnapshot(repo, { snapshotId: "symlink" });
    const path = join(root, "symlink-materialized");
    await materializeSnapshot({ repoPath: repo, commitHash: snapshot.commitHash, path });

    const linkStat = await lstat(join(path, "link.txt"));
    expect(linkStat.isSymbolicLink()).toBe(true);
    expect(await readlink(join(path, "link.txt"))).toBe("target.txt");
  });

  it("preserves executable bits", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "script.sh", "#!/bin/sh\necho hi\n");
    await chmod(join(repo, "script.sh"), 0o755);
    await commitAll(repo, "base");

    const snapshot = await captureSnapshot(repo, { snapshotId: "exec" });
    const path = join(root, "exec-materialized");
    await materializeSnapshot({ repoPath: repo, commitHash: snapshot.commitHash, path });

    const mode = (await stat(join(path, "script.sh"))).mode;
    expect(mode & 0o111).not.toBe(0);
  });

  it("preserves binary files", async () => {
    const bytes = Buffer.from([0, 1, 2, 3, 255, 254, 0, 128]);
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "data.bin", bytes);
    await commitAll(repo, "base");
    await writeFileAt(repo, "data.bin", Buffer.from([9, 0, 8, 255, 7]));

    const snapshot = await captureSnapshot(repo, { snapshotId: "binary" });
    const path = join(root, "binary-materialized");
    await materializeSnapshot({ repoPath: repo, commitHash: snapshot.commitHash, path });

    expect((await readFile(join(path, "data.bin"))).equals(Buffer.from([9, 0, 8, 255, 7]))).toBe(
      true,
    );
  });

  it("preserves working-tree renames", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "old-name.txt", "renamed content\n");
    await commitAll(repo, "base");
    await git(repo, ["mv", "old-name.txt", "new-name.txt"]);

    const snapshot = await captureSnapshot(repo, { snapshotId: "rename" });
    const path = join(root, "rename-materialized");
    await materializeSnapshot({ repoPath: repo, commitHash: snapshot.commitHash, path });
    expect(await readText(path, "new-name.txt")).toBe("renamed content\n");
    await expect(stat(join(path, "old-name.txt"))).rejects.toThrow();
  });

  it("captures snapshots inside a linked worktree without touching its parent", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "tracked.txt", "base\n");
    await commitAll(repo, "base");
    const linked = join(root, "snapshot-linked");
    await createWorktree({ repoPath: repo, path: linked, startPoint: "HEAD", branch: "snap" });
    await writeFileAt(linked, "tracked.txt", "linked change\n");

    const snapshot = await captureSnapshot(linked, { snapshotId: "linked" });
    const path = join(root, "linked-materialized");
    await materializeSnapshot({ repoPath: repo, commitHash: snapshot.commitHash, path });
    expect(await readText(path, "tracked.txt")).toBe("linked change\n");
    expect(await readText(repo, "tracked.txt")).toBe("base\n");
  });
});

describe("captureSnapshot unsupported content", () => {
  it("rejects submodules (gitlinks), naming the paths", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "keep.txt", "keep\n");
    await commitAll(repo, "base");
    await git(repo, [
      "update-index",
      "--add",
      "--cacheinfo",
      "160000,1111111111111111111111111111111111111111,vendor/sub",
    ]);
    await git(repo, ["commit", "-qm", "add gitlink"]);

    let caught: unknown;
    try {
      await captureSnapshot(repo, { snapshotId: "submodule" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UnsupportedContentError);
    expect((caught as UnsupportedContentError).paths).toContain("vendor/sub");
    expect((caught as UnsupportedContentError).message).toContain("vendor/sub");
  });

  it("rejects untracked nested repositories, naming the paths", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "keep.txt", "keep\n");
    await commitAll(repo, "base");
    const nested = join(repo, "nested-repo");
    await mkdir(nested);
    await git(nested, ["init", "-q", "-b", "main"]);
    await git(nested, ["config", "user.email", "nested@example.com"]);
    await git(nested, ["config", "user.name", "Nested"]);
    await writeFile(join(nested, "nested.txt"), "nested\n");
    await commitAll(nested, "nested base");

    await expect(captureSnapshot(repo, { snapshotId: "nested" })).rejects.toBeInstanceOf(
      UnsupportedContentError,
    );
  });

  it("rejects Git LFS managed content, naming the paths", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    await commitAll(repo, "attributes");
    await writeFileAt(repo, "payload.bin", "would be lfs\n");

    let caught: unknown;
    try {
      await captureSnapshot(repo, { snapshotId: "lfs" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UnsupportedContentError);
    expect((caught as UnsupportedContentError).paths).toContain("payload.bin");
    expect((caught as UnsupportedContentError).message).toContain("payload.bin");
  });
});
