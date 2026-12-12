import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { retainWorkerResult } from "../../../src/core/reconcile/index.ts";
import { loadChangesetRecord } from "../../../src/core/reconcile/store.ts";
import { git, readIndexBytes, tryGit, writeFileAt } from "../git/helpers.ts";
import { createHarness, must } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

/**
 * Everything the capture must leave untouched in the child worktree. `status` runs first so its
 * stat-cache refresh happens before the index is read, in both the "before" and the "after" call.
 */
async function workerFacts(path: string) {
  return {
    status: await git(path, ["status", "--porcelain"]),
    head: (await git(path, ["rev-parse", "HEAD"])).trim(),
    refs: (await git(path, ["for-each-ref", "--format=%(refname) %(objectname)"])).trim(),
    index: await readIndexBytes(path),
  };
}

function snapshotRef(workspaceId: string): string {
  return `refs/pi-workspaces/snapshots/${workspaceId}`;
}

describe("retainWorkerResult", () => {
  it("retains the delta of edits, additions and deletions without touching the child", async () => {
    const fixture = await harness.fixture({
      files: { "keep.txt": "keep\n", "change.txt": "one\n", "remove.txt": "bye\n" },
    });
    await writeFileAt(fixture.workerPath, "change.txt", "two\n");
    await writeFileAt(fixture.workerPath, "added.txt", "new\n");
    await rm(join(fixture.workerPath, "remove.txt"));
    const before = await workerFacts(fixture.workerPath);

    const retained = await retainWorkerResult({
      registry: fixture.registry,
      config: fixture.config,
      childWorkspaceId: fixture.workerWorkspaceId,
      stateDir: fixture.stateDir,
      lockDir: fixture.stateDir,
    });

    expect(retained.empty).toBe(false);
    expect([...retained.files.changed].sort()).toEqual(["added.txt", "change.txt", "remove.txt"]);
    expect(retained.files.conflicts).toEqual([]);
    expect(retained.unexpectedChanges).toEqual([]);

    // The capture used a temporary index: the child's real index, HEAD, branch-free refs and
    // working-tree status are exactly what they were before.
    expect(await workerFacts(fixture.workerPath)).toEqual(before);
    expect(existsSync(fixture.workerPath)).toBe(true);

    const integrationId = must(retained.integrationId);
    const integration = must(fixture.registry.integrations.get(integrationId));
    expect(integration.workspaceId).toBe(fixture.workerWorkspaceId);
    expect(integration.status).toBe("pending");
    expect(integration.delegationId).toBe(fixture.delegationId);
    expect(must(fixture.registry.delegations.get(fixture.delegationId)).integrationStatus).toBe(
      "pending",
    );

    const record = must(await loadChangesetRecord(fixture.stateDir, integrationId));
    expect(record.descriptor.baseTreeHash).toBe(fixture.baseTreeHash);
    expect(record.descriptor.baseRevision).toBe(fixture.baseRevision);
    expect(record.descriptor.role).toBe("worker");
    expect(record.descriptor.workspacePath).toBe(fixture.workerPath);
    expect([...record.descriptor.changes.map((change) => change.path)].sort()).toEqual([
      "added.txt",
      "change.txt",
      "remove.txt",
    ]);
    expect(record.descriptor.changes.find((change) => change.path === "remove.txt")?.status).toBe(
      "deleted",
    );
  });

  it("creates no record and removes the child when the delta is empty", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    const childSnapshot = snapshotRef(fixture.workerWorkspaceId);
    await git(fixture.repo, ["update-ref", childSnapshot, fixture.baseCommit]);
    const integrationsBefore = fixture.registry.integrations
      .listForWorkspace(fixture.workerWorkspaceId)
      .map((integration) => integration.id);

    const retained = await retainWorkerResult({
      registry: fixture.registry,
      config: fixture.config,
      childWorkspaceId: fixture.workerWorkspaceId,
      stateDir: fixture.stateDir,
      lockDir: fixture.stateDir,
    });

    expect(retained).toMatchObject({
      integrationId: null,
      empty: true,
      files: { changed: [], conflicts: [] },
      unexpectedChanges: [],
    });
    expect(
      fixture.registry.integrations
        .listForWorkspace(fixture.workerWorkspaceId)
        .map((integration) => integration.id),
    ).toEqual(integrationsBefore);
    expect(existsSync(fixture.workerPath)).toBe(false);
    expect(fixture.registry.workspaces.get(fixture.workerWorkspaceId)?.lifecycle).toBe("archived");
    expect(
      await tryGit(fixture.repo, ["rev-parse", "--verify", "--quiet", childSnapshot]),
    ).toBeNull();
    // Only the child's own snapshot ref is deleted.
    expect(
      await tryGit(fixture.repo, [
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/pi-workspaces/snapshots/base-snapshot",
      ]),
    ).not.toBeNull();
  });

  it("retains a verify child's source edits for diagnosis and reports them", async () => {
    const fixture = await harness.fixture({ files: { "src.ts": "one\n" }, role: "verify" });
    await writeFileAt(fixture.workerPath, "src.ts", "two\n");

    const retained = await retainWorkerResult({
      registry: fixture.registry,
      config: fixture.config,
      childWorkspaceId: fixture.workerWorkspaceId,
      stateDir: fixture.stateDir,
      lockDir: fixture.stateDir,
    });

    expect(retained.empty).toBe(false);
    expect(retained.files.changed).toEqual(["src.ts"]);
    expect(retained.files.conflicts).toEqual(["src.ts"]);
    expect(retained.unexpectedChanges.map((change) => change.path)).toEqual(["src.ts"]);
    expect(must(retained.integrationId)).toBeTruthy();

    const record = must(await loadChangesetRecord(fixture.stateDir, must(retained.integrationId)));
    expect(record.descriptor.role).toBe("verify");
    expect(existsSync(fixture.workerPath)).toBe(true);
  });
});
