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

const CHANGESET_REF_PREFIX = "refs/pi-workspaces/changesets/";

/**
 * Everything the capture must leave untouched in the child worktree. `status` runs first so its
 * stat-cache refresh happens before the index is read, in both the "before" and the "after" call.
 * The changeset pin is excluded because retention adds it on purpose; it is asserted on its own.
 */
async function workerFacts(path: string) {
  const refs = await git(path, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  return {
    status: await git(path, ["status", "--porcelain"]),
    head: (await git(path, ["rev-parse", "HEAD"])).trim(),
    refs: refs
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith(CHANGESET_REF_PREFIX))
      .join("\n"),
    index: await readIndexBytes(path),
  };
}

function snapshotRef(workspaceId: string): string {
  return `refs/pi-workspaces/snapshots/${workspaceId}`;
}

function changesetRef(integrationId: string): string {
  return `refs/pi-workspaces/changesets/${integrationId}`;
}

/** Every private ref of the clone, so a leaked pin or snapshot is visible. */
async function privateRefs(path: string): Promise<string[]> {
  const output = await git(path, ["for-each-ref", "--format=%(refname)", "refs/pi-workspaces/"]);
  return output.split("\n").filter((ref) => ref !== "");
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
    // working-tree status are exactly what they were before. Retention adds exactly one private
    // ref, the pin asserted below.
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

    // The result trees are pinned on a private ref named from the integration id, so an
    // aggressive gc cannot prune them before a late integrate.
    expect(await privateRefs(fixture.workerPath)).toContain(changesetRef(integrationId));
    expect(
      (await git(fixture.repo, ["rev-parse", `${changesetRef(integrationId)}^{tree}`])).trim(),
    ).toBe(record.descriptor.resultTreeHash);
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
    // An empty capture creates no changeset, so it must not leave a pin behind either.
    expect(await privateRefs(fixture.repo)).not.toContainEqual(
      expect.stringMatching(CHANGESET_REF_PREFIX),
    );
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
