import { chmod, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { integrateChangeset } from "../../../src/core/reconcile/index.ts";
import {
  acquireLease,
  processStartMarker,
  releaseLease,
} from "../../../src/core/registry/index.ts";
import { git, tryGit, writeFileAt } from "../git/helpers.ts";
import { createHarness } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

async function statusFor(repo: string, paths: readonly string[]): Promise<string[]> {
  const output = await git(repo, ["status", "--porcelain=v2", "-z"]);
  return output
    .split("\0")
    .filter((record) => record.length > 0)
    .filter((record) => paths.some((path) => record.endsWith(`\t${path}`) || record.endsWith(path)))
    .sort();
}

describe("parent state preservation", () => {
  it("preserves staged, unstaged, untracked and deleted parent changes exactly", async () => {
    const fixture = await harness.fixture({
      files: { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n", "d.txt": "d\n" },
    });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");

    // Dirty parent: a staged modification, a staged addition, an unstaged modification, an
    // untracked file and an unstaged deletion. None of them belongs to the worker delta.
    await writeFileAt(fixture.repo, "c.txt", "c staged\n");
    await writeFileAt(fixture.repo, "added.txt", "added\n");
    await fixture.git(["add", "c.txt", "added.txt"]);
    await writeFileAt(fixture.repo, "b.txt", "b unstaged\n");
    await writeFileAt(fixture.repo, "untracked.txt", "untracked\n");
    await fixture.git(["rm", "--quiet", "d.txt"]);

    const unrelated = ["b.txt", "c.txt", "added.txt", "untracked.txt", "d.txt"];
    const statusBefore = await statusFor(fixture.repo, unrelated);
    const indexBefore = await fixture.indexEntries();
    const changeset = await fixture.capture();

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });

    expect(result.applied).toBe(true);
    expect(await fixture.read("a.txt")).toBe("a worker\n");
    expect(await statusFor(fixture.repo, unrelated)).toEqual(statusBefore);

    const indexAfter = await fixture.indexEntries();
    for (const path of unrelated) {
      expect(indexAfter.get(path)).toBe(indexBefore.get(path));
    }
    expect(await fixture.read("b.txt")).toBe("b unstaged\n");
    expect(await fixture.read("untracked.txt")).toBe("untracked\n");
    await expect(stat(join(fixture.repo, "d.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("integrates binary content and mode changes byte for byte", async () => {
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x00, 0x7f]);
    const fixture = await harness.fixture({
      files: { "logo.png": Buffer.from([0x01, 0x02]), "run.sh": "#!/bin/sh\necho base\n" },
    });
    await writeFileAt(fixture.workerPath, "logo.png", binary);
    await writeFileAt(fixture.workerPath, "run.sh", "#!/bin/sh\necho worker\n");
    await chmod(join(fixture.workerPath, "run.sh"), 0o755);
    const changeset = await fixture.capture();

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });

    expect(result.applied).toBe(true);
    expect(await readFile(join(fixture.repo, "logo.png"))).toEqual(binary);
    expect((await fixture.git(["ls-files", "-s", "--", "run.sh"])).trim().split(" ")[0]).toBe(
      "100755",
    );
    const stats = await stat(join(fixture.repo, "run.sh"));
    expect(stats.mode & 0o111).not.toBe(0);
    expect(await fixture.read("run.sh")).toBe("#!/bin/sh\necho worker\n");
  });
});

describe("parent lock", () => {
  it("serialises simultaneous integrations into the same parent", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n", "b.txt": "b\n" } });
    const second = await fixture.addWorker("worker-2");
    await writeFileAt(fixture.workerPath, "a.txt", "a first\n");
    await writeFileAt(second.path, "b.txt", "b second\n");
    const firstChangeset = await fixture.capture();
    const secondChangeset = await second.capture();

    let active = 0;
    let maxActive = 0;
    const hooks = {
      async beforePublish() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 60));
        active -= 1;
      },
    };

    const [firstResult, secondResult] = await Promise.all([
      integrateChangeset({
        repoPath: fixture.repo,
        parentWorkspaceId: fixture.parentWorkspaceId,
        changeset: firstChangeset,
        registry: fixture.registry,
        config: fixture.config,
        stateDir: fixture.stateDir,
        hooks,
      }),
      integrateChangeset({
        repoPath: fixture.repo,
        parentWorkspaceId: fixture.parentWorkspaceId,
        changeset: secondChangeset,
        registry: fixture.registry,
        config: fixture.config,
        stateDir: fixture.stateDir,
        hooks,
      }),
    ]);

    expect(maxActive).toBe(1);
    expect(firstResult.applied).toBe(true);
    expect(secondResult.applied).toBe(true);
    expect(await fixture.read("a.txt")).toBe("a first\n");
    expect(await fixture.read("b.txt")).toBe("b second\n");
  });
});

describe("pre-publication revalidation", () => {
  it("aborts with ParentChangedError when the parent moves before publication", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
    const changeset = await fixture.capture();

    await expect(
      integrateChangeset({
        repoPath: fixture.repo,
        parentWorkspaceId: fixture.parentWorkspaceId,
        changeset,
        registry: fixture.registry,
        config: fixture.config,
        stateDir: fixture.stateDir,
        hooks: {
          async beforePublish() {
            await writeFileAt(fixture.repo, "a.txt", "a parent edit\n");
          },
        },
      }),
    ).rejects.toThrow(/changed while the changeset was being reconciled/);

    expect(await fixture.read("a.txt")).toBe("a parent edit\n");
    expect(fixture.registry.journal.list({ operation: "publish" })).toEqual([]);
  });

  it("refuses to publish over unresolved conflicts in the parent index", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
    const changeset = await fixture.capture();

    // Leave a real merge conflict in the parent index.
    await writeFileAt(fixture.repo, "a.txt", "parent side\n");
    await fixture.git(["commit", "-qam", "parent side"]);
    await fixture.git(["checkout", "-q", "-b", "other", "HEAD~1"]);
    await writeFileAt(fixture.repo, "a.txt", "other side\n");
    await fixture.git(["commit", "-qam", "other side"]);
    await fixture.git(["checkout", "-q", "main"]);
    await tryGit(fixture.repo, ["merge", "other"]);
    expect((await fixture.git(["diff", "--name-only", "--diff-filter=U"])).trim()).toBe("a.txt");

    await expect(
      integrateChangeset({
        repoPath: fixture.repo,
        parentWorkspaceId: fixture.parentWorkspaceId,
        changeset,
        registry: fixture.registry,
        config: fixture.config,
        stateDir: fixture.stateDir,
      }),
    ).rejects.toMatchObject({ name: "ParentUnmergedError" });
  });
});

describe("fencing", () => {
  it("refuses to publish with a stale parent fence", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n", "b.txt": "b\n" } });
    const other = await fixture.addWorker("worker-2");
    await writeFileAt(fixture.workerPath, "a.txt", "a first\n");
    await writeFileAt(other.path, "b.txt", "b second\n");

    const lease = acquireLease(
      fixture.parentWorkspaceId,
      { sessionId: "root-session", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: fixture.registry.dbPath },
    );
    const first = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset: await fixture.capture(),
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
      fence: lease.generation,
    });
    expect(first.applied).toBe(true);

    releaseLease(fixture.parentWorkspaceId, lease.generation, { dbPath: fixture.registry.dbPath });

    await expect(
      integrateChangeset({
        repoPath: fixture.repo,
        parentWorkspaceId: fixture.parentWorkspaceId,
        changeset: await other.capture(),
        registry: fixture.registry,
        config: fixture.config,
        stateDir: fixture.stateDir,
        fence: lease.generation,
      }),
    ).rejects.toMatchObject({ name: "StaleFenceError" });
    expect(await fixture.read("b.txt")).toBe("b\n");
  });
});
