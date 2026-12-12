import { chmod, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  captureChangeset,
  captureSnapshot,
  materializeSnapshot,
} from "../../../src/core/git/index.ts";
import { commitAll, createHarness, git, readIndexBytes, readText, writeFileAt } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("captureChangeset", () => {
  it("reports only the worker delta, excluding inherited parent modifications", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "inherited.txt", "base\n");
    await writeFileAt(repo, "worker.txt", "base\n");
    await writeFileAt(repo, "worker-del.txt", "delete me\n");
    await writeFileAt(repo, "worker-old.txt", "rename me\n");
    await writeFileAt(repo, "worker-mode.sh", "#!/bin/sh\n");
    await commitAll(repo, "base");

    // Parent-side modifications that must live in the base snapshot, not the delta.
    await writeFileAt(repo, "inherited.txt", "parent change\n");
    await writeFileAt(repo, "parent-new.txt", "parent added\n");
    const base = await captureSnapshot(repo, { snapshotId: "changeset-base" });

    const worker = join(root, "worker");
    await materializeSnapshot({ repoPath: repo, commitHash: base.commitHash, path: worker });

    await writeFileAt(worker, "worker.txt", "worker change\n");
    await writeFileAt(worker, "worker-new.txt", "worker added\n");
    await rm(join(worker, "worker-del.txt"));
    await rename(join(worker, "worker-old.txt"), join(worker, "worker-renamed.txt"));
    await chmod(join(worker, "worker-mode.sh"), 0o755);

    const changeset = await captureChangeset(worker, base.treeHash);
    expect(changeset.baseTreeHash).toBe(base.treeHash);
    const byPath = new Map(changeset.changes.map((change) => [change.path, change]));
    expect(byPath.has("inherited.txt")).toBe(false);
    expect(byPath.has("parent-new.txt")).toBe(false);

    expect(byPath.get("worker.txt")?.status).toBe("modified");
    expect(byPath.get("worker-new.txt")?.status).toBe("added");
    expect(byPath.get("worker-del.txt")?.status).toBe("deleted");
    expect(byPath.get("worker-renamed.txt")).toMatchObject({
      status: "renamed",
      oldPath: "worker-old.txt",
    });
    expect(byPath.get("worker-mode.sh")?.status).toBe("mode");
  });

  it("pins the result commit on a private changeset ref when an id is given", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "base\n");
    await commitAll(repo, "base");
    const base = await captureSnapshot(repo, { snapshotId: "pin-base" });
    const worker = join(root, "worker-pin");
    await materializeSnapshot({ repoPath: repo, commitHash: base.commitHash, path: worker });
    await writeFileAt(worker, "a.txt", "changed\n");

    const changeset = await captureChangeset(worker, base.treeHash, { changesetId: "cs-1" });
    expect((await git(repo, ["rev-parse", "refs/pi-workspaces/changesets/cs-1"])).trim()).toBe(
      changeset.resultCommitHash,
    );
    expect((await git(repo, ["rev-parse", `${changeset.resultCommitHash}^{tree}`])).trim()).toBe(
      changeset.resultTreeHash,
    );
  });

  it("does not modify the workspace index, HEAD or files", async () => {
    const { root, repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "base\n");
    await commitAll(repo, "base");
    const base = await captureSnapshot(repo, { snapshotId: "invariant-base" });
    const worker = join(root, "worker-invariant");
    await materializeSnapshot({ repoPath: repo, commitHash: base.commitHash, path: worker });
    await writeFileAt(worker, "a.txt", "changed\n");

    const indexBefore = await readIndexBytes(worker);
    const headBefore = (await git(worker, ["rev-parse", "HEAD"])).trim();
    await captureChangeset(worker, base.treeHash);
    expect((await readIndexBytes(worker)).equals(indexBefore)).toBe(true);
    expect((await git(worker, ["rev-parse", "HEAD"])).trim()).toBe(headBefore);
    expect(await readText(worker, "a.txt")).toBe("changed\n");
  });

  it("returns an empty delta when nothing changed since the base tree", async () => {
    const { repo } = await harness.repo();
    await writeFileAt(repo, "a.txt", "base\n");
    await commitAll(repo, "base");
    const base = await captureSnapshot(repo, { snapshotId: "empty-base" });

    const changeset = await captureChangeset(repo, base.treeHash);
    expect(changeset.changes).toEqual([]);
    expect(changeset.resultTreeHash).toBe(base.treeHash);
  });
});
