import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { retainWorkerResult } from "../../../lib/reconcile/index.ts";
import { loadChangesetRecord } from "../../../lib/reconcile/store.ts";
import { commitAll, git, readIndexBytes, tryGit, writeFileAt } from "../git/helpers.ts";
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

  it("retains committed changes with a clean working tree and they still integrate", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "one\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "two\n");
    await writeFileAt(fixture.workerPath, "committed.txt", "committed\n");
    await commitAll(fixture.workerPath, "worker commit");

    // The working tree and index are clean; the only trace of the work is the commit ahead of
    // the base snapshot the child was born from.
    expect((await git(fixture.workerPath, ["status", "--porcelain"])).trim()).toBe("");
    const head = (await git(fixture.workerPath, ["rev-parse", "HEAD"])).trim();
    expect(head).not.toBe(fixture.baseCommit);
    expect(
      (
        await git(fixture.workerPath, ["rev-list", "--count", `${fixture.baseCommit}..HEAD`])
      ).trim(),
    ).toBe("1");

    const retained = await retainWorkerResult({
      registry: fixture.registry,
      config: fixture.config,
      childWorkspaceId: fixture.workerWorkspaceId,
      stateDir: fixture.stateDir,
      lockDir: fixture.stateDir,
    });

    // Committed work is real work: it is retained as candidate changes, never removed as empty.
    expect(retained.empty).toBe(false);
    expect([...retained.files.changed].sort()).toEqual(["a.txt", "committed.txt"]);
    expect(existsSync(fixture.workerPath)).toBe(true);
    const integrationId = must(retained.integrationId);
    expect(must(fixture.registry.integrations.get(integrationId)).status).toBe("pending");
    const record = must(await loadChangesetRecord(fixture.stateDir, integrationId));
    expect([...record.descriptor.changes.map((change) => change.path)].sort()).toEqual([
      "a.txt",
      "committed.txt",
    ]);

    // The pinned result tree holds the committed content, so the candidate remains applicable
    // after retention (the end-to-end apply is covered at the delegation level, where the
    // parent is a managed worktree rather than the primary checkout on `main`).
    expect(
      (await git(fixture.repo, ["rev-parse", `${changesetRef(integrationId)}^{tree}`])).trim(),
    ).toBe(record.descriptor.resultTreeHash);
    expect(await git(fixture.repo, ["show", `${changesetRef(integrationId)}:committed.txt`])).toBe(
      "committed\n",
    );
    expect(await git(fixture.repo, ["show", `${changesetRef(integrationId)}:a.txt`])).toBe("two\n");
    expect(await fixture.read("a.txt")).toBe("one\n");
  });

  it("retains staged-only changes", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "one\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "staged\n");
    await writeFileAt(fixture.workerPath, "staged.txt", "staged new\n");
    await git(fixture.workerPath, ["add", "-A"]);
    expect((await git(fixture.workerPath, ["rev-parse", "HEAD"])).trim()).toBe(fixture.baseCommit);

    const retained = await retainWorkerResult({
      registry: fixture.registry,
      config: fixture.config,
      childWorkspaceId: fixture.workerWorkspaceId,
      stateDir: fixture.stateDir,
      lockDir: fixture.stateDir,
    });

    expect(retained.empty).toBe(false);
    expect([...retained.files.changed].sort()).toEqual(["a.txt", "staged.txt"]);
    expect(existsSync(fixture.workerPath)).toBe(true);
    expect(must(fixture.registry.integrations.get(must(retained.integrationId))).status).toBe(
      "pending",
    );
  });

  it.each(["staged", "committed"] as const)(
    "retains a %s edit masked by restoring the working copy to base",
    async (mode) => {
      const fixture = await harness.fixture({ files: { "a.txt": "base\n" } });
      await writeFileAt(fixture.workerPath, "a.txt", "edited\n");
      if (mode === "committed") {
        await commitAll(fixture.workerPath, "worker commit");
      } else {
        await git(fixture.workerPath, ["add", "a.txt"]);
      }
      // The working copy goes back to the base content, masking the edit in the
      // working result tree (staged: `MM`, committed: ` M` against the new HEAD).
      await writeFileAt(fixture.workerPath, "a.txt", "base\n");
      const before = await workerFacts(fixture.workerPath);

      const retained = await retainWorkerResult({
        registry: fixture.registry,
        config: fixture.config,
        childWorkspaceId: fixture.workerWorkspaceId,
        stateDir: fixture.stateDir,
        lockDir: fixture.stateDir,
      });

      expect(retained.empty).toBe(false);
      expect(retained.integrationId).not.toBeNull();
      expect([...retained.files.changed].sort()).toEqual(["a.txt"]);
      expect(existsSync(fixture.workerPath)).toBe(true);
      expect(await workerFacts(fixture.workerPath)).toEqual(before);

      const integrationId = must(retained.integrationId);
      expect(must(fixture.registry.integrations.get(integrationId)).status).toBe("pending");
      const record = must(await loadChangesetRecord(fixture.stateDir, integrationId));
      expect(record.descriptor.changes.map((change) => change.path)).toEqual(["a.txt"]);
      // The retained changeset captures the real staged/committed content, not the
      // restored base content the working copy currently shows.
      expect(
        (await git(fixture.repo, ["show", `${changesetRef(integrationId)}:a.txt`])).trim(),
      ).toBe("edited");
      expect(
        (await git(fixture.repo, ["rev-parse", `${changesetRef(integrationId)}^{tree}`])).trim(),
      ).toBe(record.descriptor.resultTreeHash);
    },
  );

  it("retains the working directory that replaced a staged file", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "base\n" } });
    await writeFileAt(fixture.workerPath, "generated", "staged blob\n");
    await git(fixture.workerPath, ["add", "generated"]);
    await rm(join(fixture.workerPath, "generated"));
    await writeFileAt(fixture.workerPath, "generated/kept.txt", "latest working content\n");
    const factsBefore = await workerFacts(fixture.workerPath);
    const refsBefore = await privateRefs(fixture.repo);

    let result: Awaited<ReturnType<typeof retainWorkerResult>>;
    try {
      result = await retainWorkerResult({
        registry: fixture.registry,
        config: fixture.config,
        childWorkspaceId: fixture.workerWorkspaceId,
        stateDir: fixture.stateDir,
        lockDir: fixture.stateDir,
      });
    } catch (error) {
      expect(await workerFacts(fixture.workerPath)).toEqual(factsBefore);
      expect(await privateRefs(fixture.repo)).toEqual(refsBefore);
      throw error;
    }

    expect(result.empty).toBe(false);
    expect([...result.files.changed].sort()).toEqual(["generated/kept.txt"]);
    const integrationId = must(result.integrationId);
    expect(
      await git(fixture.repo, ["show", `${changesetRef(integrationId)}:generated/kept.txt`]),
    ).toBe("latest working content\n");
    expect(await workerFacts(fixture.workerPath)).toEqual(factsBefore);
    expect([...(await privateRefs(fixture.repo))].sort()).toEqual(
      [...refsBefore, changesetRef(integrationId)].sort(),
    );
  });

  it("retains the working file that replaced a staged directory", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "base\n" } });
    await writeFileAt(fixture.workerPath, "generated/kept.txt", "staged blob\n");
    await git(fixture.workerPath, ["add", "generated/kept.txt"]);
    await rm(join(fixture.workerPath, "generated"), { recursive: true });
    await writeFileAt(fixture.workerPath, "generated", "latest working content\n");
    const factsBefore = await workerFacts(fixture.workerPath);
    const refsBefore = await privateRefs(fixture.repo);

    const result = await retainWorkerResult({
      registry: fixture.registry,
      config: fixture.config,
      childWorkspaceId: fixture.workerWorkspaceId,
      stateDir: fixture.stateDir,
      lockDir: fixture.stateDir,
    });

    expect(result.empty).toBe(false);
    expect([...result.files.changed].sort()).toEqual(["generated"]);
    const integrationId = must(result.integrationId);
    expect(await git(fixture.repo, ["show", `${changesetRef(integrationId)}:generated`])).toBe(
      "latest working content\n",
    );
    expect(await workerFacts(fixture.workerPath)).toEqual(factsBefore);
    expect([...(await privateRefs(fixture.repo))].sort()).toEqual(
      [...refsBefore, changesetRef(integrationId)].sort(),
    );
  });

  it("leaves no orphan changeset pin when retaining fails after the pin", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "base\n" } });
    await writeFileAt(fixture.workerPath, "change.txt", "new\n");
    const factsBefore = await workerFacts(fixture.workerPath);
    const refsBefore = await privateRefs(fixture.repo);
    const integrationsBefore = fixture.registry.integrations
      .listForWorkspace(fixture.workerWorkspaceId)
      .map((integration) => integration.id);
    // A regular file where the state directory must be makes persisting the
    // changeset record fail after the capture has pinned its ref.
    const blockedStateDir = join(fixture.root, "state-as-file");
    await writeFileAt(fixture.root, "state-as-file", "not a directory\n");

    await expect(
      retainWorkerResult({
        registry: fixture.registry,
        config: fixture.config,
        childWorkspaceId: fixture.workerWorkspaceId,
        stateDir: blockedStateDir,
        lockDir: fixture.stateDir,
      }),
    ).rejects.toThrow();

    expect(await workerFacts(fixture.workerPath)).toEqual(factsBefore);
    expect(await privateRefs(fixture.repo)).toEqual(refsBefore);
    expect(
      fixture.registry.integrations
        .listForWorkspace(fixture.workerWorkspaceId)
        .map((integration) => integration.id),
    ).toEqual(integrationsBefore);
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
