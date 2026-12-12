import { afterEach, describe, expect, it } from "vitest";
import {
  type IntegrationOutcome,
  integrateResult,
  notificationFor,
} from "../../../src/core/reconcile/index.ts";
import { writeFileAt } from "../git/helpers.ts";
import { createHarness } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

async function setupMerged(harnessInstance: ReturnType<typeof createHarness>) {
  const fixture = await harnessInstance.fixture({ files: { "a.txt": "a\n" } });
  await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
  const changeset = await fixture.capture();
  const outcome = await integrateResult({
    registry: fixture.registry,
    config: fixture.config,
    integrationId: fixture.integrationId,
    repoPath: fixture.repo,
    parentWorkspaceId: fixture.parentWorkspaceId,
    changeset,
    stateDir: fixture.stateDir,
    verifier: { fresh: false, revision: null },
  });
  return { fixture, outcome };
}

describe("notificationFor", () => {
  it("describes changed files, identity, cleanup and verifier freshness", async () => {
    const { fixture, outcome } = await setupMerged(harness);
    const notification = notificationFor(outcome);

    expect(notification.status).toBe("merged");
    expect(notification.applied).toBe(true);
    expect(notification.files.changed).toEqual(["a.txt"]);
    expect(notification.files.conflicts).toEqual([]);
    expect(notification.identity.parentRevision).toBe(fixture.baseRevision);
    expect(notification.identity.snapshotId).toBe(outcome.snapshotId);
    expect(notification.identity.sourceRevision).toBe(outcome.sourceRevision);
    expect(notification.cleanup).toEqual({ changeset: "retained", workspace: "retained" });
    expect(notification.verifier).toEqual({ fresh: false, revision: null });
    expect(notification.recoveryActions).toContain("rerun_verification");
    expect(notification.summary.startsWith("integrated 1 file")).toBe(true);
    expect(notification.coalesceKey).toContain(fixture.integrationId);
  });

  it("names the conflict paths and never repeats completion text", async () => {
    const fixture = await harness.fixture({ files: { "f.txt": "one\ntwo\nthree\n" } });
    await writeFileAt(fixture.repo, "f.txt", "PARENT\ntwo\nthree\n");
    await writeFileAt(fixture.workerPath, "f.txt", "WORKER\ntwo\nthree\n");
    const changeset = await fixture.capture();
    const outcome = await integrateResult({
      registry: fixture.registry,
      config: fixture.config,
      integrationId: fixture.integrationId,
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      stateDir: fixture.stateDir,
    });

    const notification = notificationFor(outcome);
    expect(notification.status).toBe("conflict");
    expect(notification.files.conflicts).toEqual(["f.txt"]);
    expect(notification.files.changed).toEqual([]);
    expect(notification.summary).toBe("conflict in 1 file: f.txt");
    expect(notification.summary).not.toMatch(/task|completed|done/i);
  });

  it("coalesces identical events and distinguishes different ones", async () => {
    const { outcome } = await setupMerged(harness);
    const first = notificationFor(outcome);
    const second = notificationFor({ ...outcome });
    expect(second.coalesceKey).toBe(first.coalesceKey);

    const different: IntegrationOutcome = { ...outcome, changedPaths: ["b.txt", "a.txt"] };
    expect(notificationFor(different).coalesceKey).not.toBe(first.coalesceKey);
    expect(notificationFor(different).files.changed).toEqual(["a.txt", "b.txt"]);
  });

  it("describes a pending integration as retained and awaiting the parent's decision", async () => {
    const { outcome } = await setupMerged(harness);
    const notification = notificationFor({
      ...outcome,
      status: "pending",
      applied: false,
      cleanup: { changeset: "retained", workspace: "retained" },
    });

    expect(notification.status).toBe("pending");
    expect(notification.applied).toBe(false);
    expect(notification.summary).toContain("retained");
    expect(notification.summary).toContain("integrate");
    expect(notification.summary).toMatch(/await/i);
    expect(notification.summary).not.toMatch(/safe point|safe boundary|automatic/i);
  });

  it("refuses to report merged before durable application", async () => {
    const { outcome } = await setupMerged(harness);
    expect(() => notificationFor({ ...outcome, applied: false })).toThrow(
      /before durable application/,
    );
  });
});
