import { stat } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig } from "../../../src/core/config.ts";
import {
  discardChangeset,
  type IntegrationOutcome,
  inspectChangeset,
  integrateResult,
  retryIntegration,
} from "../../../src/core/reconcile/index.ts";
import { tryGit, writeFileAt } from "../git/helpers.ts";
import { createHarness, must } from "./helpers.ts";

const harness = createHarness();

afterEach(async () => {
  await harness.cleanup();
});

async function directoryExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function changesetRef(integrationId: string): string {
  return `refs/pi-workspaces/changesets/${integrationId}`;
}

describe("integrateResult", () => {
  it("records a durable merge and retains the changeset by default", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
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
    });

    expect(outcome.status).toBe("merged");
    expect(outcome.applied).toBe(true);
    expect(outcome.changedPaths).toEqual(["a.txt"]);
    expect(outcome.cleanup.changeset).toBe("retained");
    expect(outcome.cleanup.workspace).toBe("retained");
    // Reconciliation never removes the worktree, and the durable merge no longer needs the pin.
    expect(
      await tryGit(fixture.repo, [
        "rev-parse",
        "--verify",
        "--quiet",
        changesetRef(fixture.integrationId),
      ]),
    ).toBeNull();
    expect(outcome.changesetPath).not.toBeNull();
    expect(await directoryExists(must(outcome.changesetPath))).toBe(true);

    expect(await fixture.read("a.txt")).toBe("a worker\n");
    expect(must(fixture.registry.integrations.get(fixture.integrationId)).status).toBe("merged");
    expect(must(fixture.registry.delegations.get(fixture.delegationId)).integrationStatus).toBe(
      "merged",
    );
  });

  it("keeps a conflicting changeset intact with paths and recovery actions", async () => {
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

    expect(outcome.status).toBe("conflict");
    expect(outcome.applied).toBe(false);
    expect(outcome.conflictPaths).toContain("f.txt");
    expect(outcome.recoveryActions).toEqual(["inspect", "retry", "discard"]);
    expect(outcome.cleanup.changeset).toBe("retained");
    expect(outcome.cleanup.workspace).toBe("retained");
    expect(await fixture.read("f.txt")).toBe("PARENT\ntwo\nthree\n");
    // Nothing was applied, so the retained result stays pinned for a retry.
    expect(
      (
        await tryGit(fixture.repo, [
          "rev-parse",
          "--verify",
          "--quiet",
          `${changesetRef(fixture.integrationId)}^{tree}`,
        ])
      )?.trim(),
    ).toBe(changeset.resultTreeHash);

    const inspected = await inspectChangeset({
      registry: fixture.registry,
      integrationId: fixture.integrationId,
      stateDir: fixture.stateDir,
    });
    expect(inspected.retained).toBe(true);
    expect(must(inspected.changeset).descriptor.changes.map((change) => change.path)).toEqual([
      "f.txt",
    ]);
    expect(must(inspected.outcome).conflictPaths).toEqual(["f.txt"]);
    expect(inspected.integration.status).toBe("conflict");
  });

  it("removes the retained changeset only after durable success when retention is off", async () => {
    const config = {
      ...defaultConfig,
      retention: { ...defaultConfig.retention, keepChangesets: false },
    };
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" }, config });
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
    });

    expect(outcome.status).toBe("merged");
    expect(outcome.cleanup.changeset).toBe("removed");
    expect(await directoryExists(must(outcome.changesetPath))).toBe(false);

    const inspected = await inspectChangeset({
      registry: fixture.registry,
      integrationId: fixture.integrationId,
      stateDir: fixture.stateDir,
    });
    expect(inspected.retained).toBe(false);
    expect(inspected.changeset).toBeNull();
    expect(inspected.integration.status).toBe("merged");
  });

  it("retries a conflicted changeset once the parent stopped conflicting", async () => {
    const fixture = await harness.fixture({ files: { "f.txt": "one\ntwo\nthree\n" } });
    await writeFileAt(fixture.repo, "f.txt", "PARENT\ntwo\nthree\n");
    await writeFileAt(fixture.workerPath, "f.txt", "WORKER\ntwo\nthree\n");
    const changeset = await fixture.capture();

    const conflict = await integrateResult({
      registry: fixture.registry,
      config: fixture.config,
      integrationId: fixture.integrationId,
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      stateDir: fixture.stateDir,
    });
    expect(conflict.status).toBe("conflict");

    // The parent resolves its own side; retry integrates the same retained changeset.
    await fixture.git(["checkout", "--", "f.txt"]);
    const retried = await retryIntegration({
      registry: fixture.registry,
      config: fixture.config,
      integrationId: fixture.integrationId,
      stateDir: fixture.stateDir,
    });

    expect(retried.status).toBe("merged");
    expect(retried.applied).toBe(true);
    expect(await fixture.read("f.txt")).toBe("WORKER\ntwo\nthree\n");
  });

  it("discards a changeset and removes its retained directory", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
    const changeset = await fixture.capture();
    const outcome: IntegrationOutcome = await integrateResult({
      registry: fixture.registry,
      config: fixture.config,
      integrationId: fixture.integrationId,
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      stateDir: fixture.stateDir,
      hooks: {
        // The parent moves mid-flight, so publication aborts with a known engine failure.
        async beforePublish() {
          await writeFileAt(fixture.repo, "a.txt", "parent moved\n");
        },
      },
    });
    expect(outcome.status).toBe("failed");
    expect(outcome.failure).toBe("parent_changed");
    expect(outcome.recoveryActions).toContain("discard");

    const discarded = await discardChangeset({
      registry: fixture.registry,
      integrationId: fixture.integrationId,
      stateDir: fixture.stateDir,
      reason: "diagnosed and dropped",
    });
    expect(discarded.discarded).toBe(true);
    expect(discarded.changesetRemoved).toBe(true);
    expect(await directoryExists(must(outcome.changesetPath))).toBe(false);
    // Dropping the record drops its pin as well: the result trees are no longer recoverable and
    // nothing may keep them alive.
    expect(
      await tryGit(fixture.repo, [
        "rev-parse",
        "--verify",
        "--quiet",
        changesetRef(fixture.integrationId),
      ]),
    ).toBeNull();
    expect(must(fixture.registry.integrations.get(fixture.integrationId)).status).toBe("discarded");

    const again = await discardChangeset({
      registry: fixture.registry,
      integrationId: fixture.integrationId,
      stateDir: fixture.stateDir,
    });
    expect(again.changesetRemoved).toBe(false);
    expect(must(again.integration).status).toBe("discarded");
  });
});

describe("integration state machine", () => {
  it("moves through pending -> integrating -> merged", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
    const changeset = await fixture.capture();
    const observed: string[] = [];

    const outcome = await integrateResult({
      registry: fixture.registry,
      config: fixture.config,
      integrationId: fixture.integrationId,
      repoPath: fixture.repo,
      parentWorkspaceId: fixture.parentWorkspaceId,
      changeset,
      stateDir: fixture.stateDir,
      hooks: {
        beforePublish() {
          observed.push(must(fixture.registry.integrations.get(fixture.integrationId)).status);
        },
      },
    });

    expect(observed).toEqual(["integrating"]);
    expect(outcome.status).toBe("merged");
  });

  it("fails without touching the parent when the parent index has unresolved conflicts", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
    await writeFileAt(fixture.workerPath, "a.txt", "a worker\n");
    const changeset = await fixture.capture();

    await writeFileAt(fixture.repo, "a.txt", "parent side\n");
    await fixture.git(["commit", "-qam", "parent side"]);
    await fixture.git(["checkout", "-q", "-b", "other", "HEAD~1"]);
    await writeFileAt(fixture.repo, "a.txt", "other side\n");
    await fixture.git(["commit", "-qam", "other side"]);
    await fixture.git(["checkout", "-q", "main"]);
    await fixture.git(["merge", "other"]).catch(() => undefined);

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
    expect(outcome.failure).toBe("unmerged_index");
    expect(outcome.applied).toBe(false);
    expect(outcome.recoveryActions).toContain("retry");
    expect(must(fixture.registry.integrations.get(fixture.integrationId)).status).toBe("failed");
  });
});

describe("safe-point orchestration", () => {
  it("leaves a completed worker pending while the parent is mid-turn", async () => {
    const fixture = await harness.fixture({ files: { "a.txt": "a\n" } });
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
      parentMidTurn: true,
    });

    expect(outcome.status).toBe("pending");
    expect(outcome.queued).toBe(true);
    expect(outcome.applied).toBe(false);
    expect(await fixture.read("a.txt")).toBe("a\n");
    expect(must(fixture.registry.integrations.get(fixture.integrationId)).status).toBe("pending");
    expect(must(fixture.registry.delegations.get(fixture.delegationId)).integrationStatus).toBe(
      "pending",
    );
  });
});
