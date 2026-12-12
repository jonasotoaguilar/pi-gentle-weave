import { afterEach, describe, expect, it } from "vitest";
import { integrateChangeset } from "../../../src/core/reconcile/index.ts";
import { writeFileAt } from "../git/helpers.ts";
import { createHarness, must } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("integrateChangeset", () => {
  it("integrates disjoint worker changes and stages them without moving HEAD", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n", "b.txt": "b\n" } });
    await writeFileAt(fixture.workerPath, "b.txt", "b worker\n");
    await writeFileAt(fixture.workerPath, "worker.txt", "new\n");
    const changeset = await fixture.capture();

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });

    expect(result.failure).toBeNull();
    expect(result.applied).toBe(true);
    expect(result.conflictPaths).toEqual([]);
    expect([...result.changedPaths].sort()).toEqual(["b.txt", "worker.txt"]);
    expect(await fixture.read("b.txt")).toBe("b worker\n");
    expect(await fixture.read("worker.txt")).toBe("new\n");
    expect(await fixture.read("a.txt")).toBe("a\n");

    // HEAD never moves: the parent reviews and commits integrated changes itself.
    expect((await fixture.git(["rev-parse", "HEAD"])).trim()).toBe(fixture.baseRevision);

    // Integrated content is staged and matches the merged tree exactly.
    const staged = await fixture.indexEntries();
    expect(must(staged.get("b.txt"))).toBe(
      `100644 ${(await fixture.git(["rev-parse", `${result.mergedTreeHash}:b.txt`])).trim()}`,
    );
    expect(must(staged.get("worker.txt"))).toBe(
      `100644 ${(await fixture.git(["rev-parse", `${result.mergedTreeHash}:worker.txt`])).trim()}`,
    );
    // Unrelated files are untouched.
    expect(must(staged.get("a.txt"))).toBe(
      `100644 ${(await fixture.git(["rev-parse", `${fixture.baseRevision}:a.txt`])).trim()}`,
    );

    const journal = fixture.registry.journal.list({ operation: "publish" });
    expect(journal.length).toBe(1);
    expect(must(journal[0]).state).toBe("completed");
  });

  it("merges different functions of the same file with a dirty parent", async () => {
    const original = "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 2;\n}\n";
    const parentVersion = "function a() {\n  return 10;\n}\n\nfunction b() {\n  return 2;\n}\n";
    const workerVersion = "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 20;\n}\n";
    const merged = "function a() {\n  return 10;\n}\n\nfunction b() {\n  return 20;\n}\n";
    const fixture = await harness.fixture({ files: { "lib.ts": original } });

    // The parent edits function a while the worker edits function b.
    await writeFileAt(fixture.repo, "lib.ts", parentVersion);
    await writeFileAt(fixture.workerPath, "lib.ts", workerVersion);
    const changeset = await fixture.capture();

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });

    expect(result.failure).toBeNull();
    expect(result.applied).toBe(true);
    expect(result.conflictPaths).toEqual([]);
    expect(await fixture.read("lib.ts")).toBe(merged);
  });

  it("does not re-apply inherited parent modifications the worker never touched", async () => {
    const fixture = await harness.fixture({ files: { "shared.txt": "v1\n" } });
    await writeFileAt(fixture.workerPath, "other.txt", "worker\n");
    const changeset = await fixture.capture();

    // The parent keeps evolving the file the worker inherited but did not change.
    await writeFileAt(fixture.repo, "shared.txt", "v2 from parent\n");

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });

    expect(result.applied).toBe(true);
    expect(result.changedPaths).toEqual(["other.txt"]);
    expect(await fixture.read("shared.txt")).toBe("v2 from parent\n");
    expect(await fixture.read("other.txt")).toBe("worker\n");
  });

  it("reports overlapping hunks as a conflict and leaves the parent unchanged", async () => {
    const fixture = await harness.fixture({ files: { "f.txt": "one\ntwo\nthree\n" } });
    await writeFileAt(fixture.repo, "f.txt", "PARENT\ntwo\nthree\n");
    await writeFileAt(fixture.workerPath, "f.txt", "WORKER\ntwo\nthree\n");

    const statusBefore = await fixture.statusV2();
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

    expect(result.applied).toBe(false);
    expect(result.failure).toBe("conflict");
    expect(result.conflictPaths).toContain("f.txt");
    expect(result.journalId).toBeNull();
    expect(await fixture.read("f.txt")).toBe("PARENT\ntwo\nthree\n");
    expect(await fixture.statusV2()).toBe(statusBefore);
    expect((await fixture.indexEntries()).size).toBe(indexBefore.size);
    expect(fixture.registry.journal.list({ operation: "publish" })).toEqual([]);
  });
});
