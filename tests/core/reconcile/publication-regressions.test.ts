import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  integrateChangeset,
  integrateResult,
  type ReconcileHooks,
  recoverInterruptedIntegrations,
} from "../../../src/core/reconcile/index.ts";
import { writeFileAt } from "../git/helpers.ts";
import { createHarness, must } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

/** A writer that writes the file and then dies, leaving the index update unperformed. */
function writeThenThrow(crashOnCall: number, alsoFailRestore = false): ReconcileHooks {
  let calls = 0;
  return {
    async writeFile(request) {
      calls += 1;
      if (alsoFailRestore && calls === crashOnCall + 1) {
        throw new Error("injected crash while restoring the parent");
      }
      await writeFile(request.absolutePath, request.content ?? Buffer.alloc(0));
      if (calls === crashOnCall) {
        throw new Error("injected crash after writing the parent file");
      }
    },
  };
}

interface ParentSnapshot {
  status: string;
  index: Map<string, string>;
  head: string;
  stash: string;
}

async function parentSnapshot(fixture: {
  statusV2(): Promise<string>;
  indexEntries(): Promise<Map<string, string>>;
  git(args: string[]): Promise<string>;
}): Promise<ParentSnapshot> {
  return {
    status: await fixture.statusV2(),
    index: await fixture.indexEntries(),
    head: (await fixture.git(["rev-parse", "HEAD"])).trim(),
    stash: await fixture.git(["stash", "list"]),
  };
}

async function expectParentUnchanged(
  fixture: {
    statusV2(): Promise<string>;
    indexEntries(): Promise<Map<string, string>>;
    git(args: string[]): Promise<string>;
    read(path: string): Promise<string>;
  },
  snapshot: ParentSnapshot,
): Promise<void> {
  expect(await fixture.statusV2()).toBe(snapshot.status);
  expect(await fixture.indexEntries()).toEqual(snapshot.index);
  expect((await fixture.git(["rev-parse", "HEAD"])).trim()).toBe(snapshot.head);
  expect(await fixture.git(["stash", "list"])).toBe(snapshot.stash);
  expect(await fixture.read("a.txt")).toBe("a\n");
}

describe("publication of a renamed path", () => {
  it("publishes the worker edit into the path the parent renamed", async () => {
    const base = `${Array.from({ length: 24 }, (_, index) => `line${index + 1}`).join("\n")}\n`;
    const worker = base.replace("line3\n", "worker line3\n");
    const fixture = await harness.fixture({ files: { "old.txt": base } });

    await writeFileAt(fixture.workerPath, "old.txt", worker);
    // The parent renames while the worker still edits the pre-rename path.
    await fixture.git(["mv", "old.txt", "new.txt"]);
    const changeset = await fixture.capture();

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      integrationId: fixture.integrationId,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });

    expect(result.failure).toBeNull();
    expect(result.applied).toBe(true);
    expect(result.changedPaths).toEqual(["new.txt"]);
    expect(await fixture.read("new.txt")).toBe(worker);
    await expect(stat(join(fixture.repo, "old.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    const staged = await fixture.indexEntries();
    expect(staged.get("old.txt")).toBeUndefined();
    expect(must(staged.get("new.txt"))).toBe(
      `100644 ${(await fixture.git(["rev-parse", `${must(result.mergedTreeHash)}:new.txt`])).trim()}`,
    );
    // The integrated content is staged, not merely written: worktree and index agree.
    expect(await fixture.git(["diff", "--name-only"])).toBe("");
  });
});

describe("interrupted publication", () => {
  it("restores a path whose file was written before its index update", async () => {
    const fixture = await harness.fixture({
      files: { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" },
    });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
    await writeFileAt(fixture.workerPath, "b.txt", "b worker\n");
    await writeFileAt(fixture.workerPath, "c.txt", "c worker\n");
    const changeset = await fixture.capture();
    const snapshot = await parentSnapshot(fixture);
    expect(snapshot.status).toBe("");

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      integrationId: fixture.integrationId,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
      hooks: { writeFile: must(writeThenThrow(3).writeFile) },
    });

    expect(result.applied).toBe(false);
    expect(result.failure).toBe("publish_failed");
    // No recovery run: the inline rollback already restored the parent exactly.
    await expectParentUnchanged(fixture, snapshot);
    expect(await fixture.read("b.txt")).toBe("b\n");
    expect(await fixture.read("c.txt")).toBe("c\n");
    expect(must(fixture.registry.journal.get(must(result.journalId))).state).toBe("rolled_back");
    expect(fixture.registry.journal.listIncomplete("reconcile")).toEqual([]);
  });

  it("rolls back through recovery when the inline restore cannot finish", async () => {
    const fixture = await harness.fixture({
      files: { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" },
    });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
    await writeFileAt(fixture.workerPath, "b.txt", "b worker\n");
    await writeFileAt(fixture.workerPath, "c.txt", "c worker\n");
    const changeset = await fixture.capture();
    const snapshot = await parentSnapshot(fixture);

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      integrationId: fixture.integrationId,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
      hooks: { writeFile: must(writeThenThrow(3, true).writeFile) },
    });

    expect(result.applied).toBe(false);
    expect(result.failure).toBe("publish_failed");
    const journalId = must(result.journalId);
    // The restore could not finish: the entry stays open for recovery.
    expect(must(fixture.registry.journal.get(journalId)).state).toBe("started");
    expect(fixture.registry.journal.listIncomplete("reconcile").length).toBe(1);

    const first = await recoverInterruptedIntegrations({
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });
    expect(first.recovered.length).toBe(1);
    const recovered = must(first.recovered[0]);
    expect(recovered.journalId).toBe(journalId);
    expect(recovered.action).toBe("rolled_back");
    expect([...recovered.skipped]).toEqual([]);
    expect([...recovered.restored].sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
    await expectParentUnchanged(fixture, snapshot);
    expect(await fixture.read("b.txt")).toBe("b\n");
    expect(await fixture.read("c.txt")).toBe("c\n");
    expect(must(fixture.registry.journal.get(journalId)).state).toBe("rolled_back");

    // Idempotent: a second recovery is a no-op and leaves the parent byte-identical.
    const second = await recoverInterruptedIntegrations({
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });
    expect(second.recovered).toEqual([]);
    await expectParentUnchanged(fixture, snapshot);
    expect(await fixture.read("b.txt")).toBe("b\n");
    expect(await fixture.read("c.txt")).toBe("c\n");
  });
});

describe("writer temp files", () => {
  it("never consumes an untracked file that matches the old temp pattern", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n", "b.txt": "b\n" } });
    await writeFileAt(fixture.workerPath, "b.txt", "b worker\n");
    // A user file that happens to carry the name the writer used to reserve for itself.
    await writeFileAt(fixture.repo, "b.txt.pi-ws.tmp", "user data that must survive\n");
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
    expect(await fixture.read("b.txt")).toBe("b worker\n");
    expect(await fixture.read("b.txt.pi-ws.tmp")).toBe("user data that must survive\n");
    const untracked = (await fixture.git(["ls-files", "--others", "--exclude-standard"]))
      .trim()
      .split("\n");
    expect(untracked).toContain("b.txt.pi-ws.tmp");
  });
});

describe("role protection inside integrateChangeset", () => {
  it("refuses a verify-role source edit even when called directly", async () => {
    const source = "export const value = 1;\n";
    const fixture = await harness.fixture({ files: { "src/app.ts": source }, role: "verify" });
    await writeFileAt(fixture.workerPath, "src/app.ts", "verify rewrote the source\n");
    const changeset = await fixture.capture("verify");
    const snapshot = await parentSnapshot(fixture);

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      integrationId: fixture.integrationId,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });

    expect(result.applied).toBe(false);
    expect(result.failure).toBe("role_violation");
    expect(result.changedPaths).toEqual([]);
    expect(result.journalId).toBeNull();
    expect(await fixture.read("src/app.ts")).toBe(source);
    expect(await fixture.statusV2()).toBe(snapshot.status);
    expect(await fixture.indexEntries()).toEqual(snapshot.index);
    expect(fixture.registry.journal.list({ operation: "publish" })).toEqual([]);

    const outcome = await integrateResult({
      registry: fixture.registry,
      config: fixture.config,
      integrationId: fixture.integrationId,
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      stateDir: fixture.stateDir,
    });
    expect(outcome.status).toBe("failed");
    expect(outcome.failure).toBe("role_violation");
    expect(outcome.applied).toBe(false);
    expect(outcome.unexpectedChanges.map((entry) => entry.path)).toEqual(["src/app.ts"]);
    expect(await fixture.read("src/app.ts")).toBe(source);
  });
});
