import { afterEach, describe, expect, it } from "vitest";
import { isSafeIntegrationPoint, queueForSafePoint } from "../../../src/core/reconcile/index.ts";
import {
  acquireLease,
  isProcessAlive,
  processStartMarker,
  releaseLease,
} from "../../../src/core/registry/index.ts";
import { writeFileAt } from "../git/helpers.ts";
import { createHarness, must } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

describe("isSafeIntegrationPoint", () => {
  it("is true for an idle parent with no in-flight writer", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    await expect(
      isSafeIntegrationPoint({
        registry: fixture.registry,
        parentWorkspaceId: fixture.parentWorkspaceId,
      }),
    ).resolves.toBe(true);
  });

  it("is false while the parent is mid-turn", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    await expect(
      isSafeIntegrationPoint({
        registry: fixture.registry,
        parentWorkspaceId: fixture.parentWorkspaceId,
        parentMidTurn: true,
      }),
    ).resolves.toBe(false);
  });

  it("is false while a completed worker still holds a live writer lease", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    const lease = acquireLease(
      fixture.workerWorkspaceId,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: fixture.registry.dbPath },
    );
    expect(isProcessAlive(process.pid)).toBe(true);
    try {
      await expect(
        isSafeIntegrationPoint({
          registry: fixture.registry,
          parentWorkspaceId: fixture.parentWorkspaceId,
        }),
      ).resolves.toBe(false);
    } finally {
      releaseLease(fixture.workerWorkspaceId, lease.generation, {
        dbPath: fixture.registry.dbPath,
      });
    }
  });

  it("is false while a delegation is still running", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    fixture.registry.delegations.setExecutionStatus(fixture.delegationId, "running");
    await expect(
      isSafeIntegrationPoint({
        registry: fixture.registry,
        parentWorkspaceId: fixture.parentWorkspaceId,
      }),
    ).resolves.toBe(false);
  });
});

describe("queueForSafePoint", () => {
  it("leaves a completed worker integration_pending until the parent is safe", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
    const lease = acquireLease(
      fixture.workerWorkspaceId,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: fixture.registry.dbPath },
    );

    try {
      const queued = await queueForSafePoint({
        registry: fixture.registry,
        integrationId: fixture.integrationId,
      });
      expect(queued.queued).toBe(true);
      expect(queued.safe).toBe(false);
      expect(queued.reason).toBe("live_writer_lease");
      expect(queued.integration.status).toBe("pending");
      expect(must(fixture.registry.delegations.get(fixture.delegationId)).integrationStatus).toBe(
        "pending",
      );
    } finally {
      releaseLease(fixture.workerWorkspaceId, lease.generation, {
        dbPath: fixture.registry.dbPath,
      });
    }

    const safe = await queueForSafePoint({
      registry: fixture.registry,
      integrationId: fixture.integrationId,
    });
    expect(safe.queued).toBe(false);
    expect(safe.safe).toBe(true);
    expect(safe.reason).toBe("safe");
  });
});
