import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  integrateChangeset,
  type ReconcileHooks,
  recoverInterruptedIntegrations,
} from "../../../src/core/reconcile/index.ts";
import { writeFileAt } from "../git/helpers.ts";
import { createHarness, must } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

/** A writer that dies after the first file, like a process killed mid-publication. */
function crashingWriter(): ReconcileHooks {
  let writes = 0;
  return {
    async writeFile(request) {
      writes += 1;
      if (writes > 1) throw new Error("injected crash while writing the parent");
      await writeFile(request.absolutePath, request.content ?? Buffer.alloc(0));
    },
  };
}

describe("recoverInterruptedIntegrations", () => {
  it("rolls back a publication that stopped between file writes", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n", "b.txt": "b\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
    await writeFileAt(fixture.workerPath, "b.txt", "b worker\n");
    const changeset = await fixture.capture();

    const result = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      integrationId: fixture.integrationId,
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
      hooks: crashingWriter(),
    });

    expect(result.applied).toBe(false);
    expect(result.failure).toBe("publish_failed");
    const journalId = must(result.journalId);
    // The interrupted publication leaves the parent half-written and the journal open.
    expect(await fixture.read("a.txt")).toBe("a worker\n");
    expect(await fixture.read("b.txt")).toBe("b\n");
    expect(must(fixture.registry.journal.get(journalId)).state).toBe("started");
    expect(fixture.registry.journal.listIncomplete("reconcile").length).toBe(1);

    const recovery = await recoverInterruptedIntegrations({
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });

    expect(recovery.recovered.length).toBe(1);
    const entry = must(recovery.recovered[0]);
    expect(entry.journalId).toBe(journalId);
    expect(entry.action).toBe("rolled_back");
    // Only the file that was actually written needed restoring.
    expect(entry.restored).toEqual(["a.txt"]);
    expect(entry.skipped).toEqual([]);
    expect(await fixture.read("a.txt")).toBe("a\n");
    expect(await fixture.read("b.txt")).toBe("b\n");
    expect(await fixture.statusV2()).toBe("");
    expect((await fixture.indexEntries()).get("a.txt")).toBe(
      `100644 ${(await fixture.git(["rev-parse", `${fixture.baseRevision}:a.txt`])).trim()}`,
    );
    expect(must(fixture.registry.journal.get(journalId)).state).toBe("rolled_back");
    expect(must(fixture.registry.integrations.get(fixture.integrationId)).status).toBe("failed");

    // Idempotent: nothing left to recover.
    const second = await recoverInterruptedIntegrations({
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });
    expect(second.recovered).toEqual([]);
    expect(await fixture.read("a.txt")).toBe("a\n");
  });

  it("completes a publication that was durably applied before its journal was closed", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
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
    expect(result.applied).toBe(true);
    const completed = must(fixture.registry.journal.get(must(result.journalId)));
    expect(completed.state).toBe("completed");

    // Re-open the same payload as if the process died after applying it but before completing
    // the journal entry. Recovery must replay (keep) it, never undo a durable application.
    fixture.registry.journal.start("reconcile", "publish", completed.payload);

    const recovery = await recoverInterruptedIntegrations({
      registry: fixture.registry,
      config: fixture.config,
      stateDir: fixture.stateDir,
    });

    expect(recovery.recovered.length).toBe(1);
    expect(must(recovery.recovered[0]).action).toBe("completed");
    expect(await fixture.read("a.txt")).toBe("a worker\n");
    expect(fixture.registry.journal.listIncomplete("reconcile")).toEqual([]);
  });
});
