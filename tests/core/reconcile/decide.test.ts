import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChildWorkspace, createRootWorkspace } from "../../../lib/lifecycle/index.ts";
import { worktreeTree } from "../../../lib/reconcile/gitstate.ts";
import {
  discardRetained,
  inspectRetained,
  integrateRetained,
  type RetainedWorkerResult,
  retainWorkerResult,
} from "../../../lib/reconcile/index.ts";
import { loadChangesetRecord } from "../../../lib/reconcile/store.ts";
import { acquireLease, processStartMarker, releaseLease } from "../../../lib/registry/index.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { commitAll, git, readIndexBytes, readText, tryGit, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../lifecycle/helpers.ts";
import { must } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

/** Observable facts of a checkout; an integration must never change the primary one. */
async function repoFacts(path: string) {
  return {
    status: (await git(path, ["status", "--porcelain"])).trimEnd(),
    head: (await git(path, ["rev-parse", "HEAD"])).trim(),
    branch: (await git(path, ["symbolic-ref", "--short", "HEAD"])).trim(),
    index: await readIndexBytes(path),
    // Tree of the whole worktree content (tracked, staged, unstaged, deletions, untracked).
    tree: await worktreeTree(path),
  };
}

function snapshotRef(workspaceId: string): string {
  return `refs/pi-workspaces/snapshots/${workspaceId}`;
}

function changesetRef(integrationId: string): string {
  return `refs/pi-workspaces/changesets/${integrationId}`;
}

async function refExists(ref: string): Promise<boolean> {
  return (await tryGit(h.repo, ["rev-parse", "--verify", "--quiet", ref])) !== null;
}

interface ChildFixture {
  parent: WorkspaceRecord;
  child: WorkspaceRecord;
  delegationId: string;
}

/** A real worker/verify child born from a parent worktree, as production creates it. */
async function childOf(role: "worker" | "verify" = "worker"): Promise<ChildFixture> {
  const parent = await createRootWorkspace(h.context());
  const delegation = h.registry.delegations.create({
    role,
    parentWorkspaceId: parent.id,
    executionStatus: "succeeded",
  });
  const child = must(
    await createChildWorkspace(
      h.context({ parentWorkspaceId: parent.id, role, delegationId: delegation.id }),
    ),
  );
  return { parent, child, delegationId: delegation.id };
}

async function retain(child: WorkspaceRecord): Promise<RetainedWorkerResult> {
  return retainWorkerResult({
    registry: h.registry,
    config: h.config,
    childWorkspaceId: child.id,
    stateDir: h.stateDir,
    lockDir: h.stateDir,
  });
}

function integrate(integrationId: string) {
  return integrateRetained({
    registry: h.registry,
    config: h.config,
    integrationId,
    stateDir: h.stateDir,
    lockDir: h.stateDir,
  });
}

function discard(integrationId: string) {
  return discardRetained({
    registry: h.registry,
    config: h.config,
    integrationId,
    stateDir: h.stateDir,
    lockDir: h.stateDir,
  });
}

function inspect(integrationId: string) {
  return inspectRetained({ registry: h.registry, integrationId, stateDir: h.stateDir });
}

describe("integrateRetained", () => {
  it("applies the retained delta to the parent it was born from, stages it, never commits", async () => {
    await writeFileAt(h.repo, "shared.txt", "base\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf();
    await writeFileAt(child.path, "shared.txt", "worker\n");
    await writeFileAt(child.path, "added.txt", "new\n");
    const retained = await retain(child);
    const integrationId = must(retained.integrationId);

    const primaryBefore = await repoFacts(h.repo);
    const parentHead = (await git(parent.path, ["rev-parse", "HEAD"])).trim();
    const parentBranch = (await git(parent.path, ["symbolic-ref", "--short", "HEAD"])).trim();
    expect(await refExists(snapshotRef(child.id))).toBe(true);

    const decided = await integrate(integrationId);

    expect(decided.idempotent).toBe(false);
    expect(decided.status).toBe("merged");
    expect(decided.applied).toBe(true);
    expect([...decided.changedPaths].sort()).toEqual(["added.txt", "shared.txt"]);
    expect(decided.conflictPaths).toEqual([]);
    expect(decided.removedPath).toBe(child.path);

    // The delta landed on the worktree the child was born from, never on the primary checkout.
    expect(await readText(parent.path, "shared.txt")).toBe("worker\n");
    expect(await readText(parent.path, "added.txt")).toBe("new\n");
    expect(await repoFacts(h.repo)).toEqual(primaryBefore);

    // Uncommitted and staged exactly as the engine stages a worker delta. HEAD and branch never
    // move: the parent reviews the staged content and decides whether to commit.
    const parentStatus = await git(parent.path, ["status", "--porcelain"]);
    expect(parentStatus).toContain("M  shared.txt");
    expect(parentStatus).toContain("A  added.txt");
    expect((await git(parent.path, ["rev-parse", "HEAD"])).trim()).toBe(parentHead);
    expect((await git(parent.path, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(parentBranch);

    // The child and its private base snapshot are gone; the record is archived.
    expect(existsSync(child.path)).toBe(false);
    expect(await refExists(snapshotRef(child.id))).toBe(false);
    expect(h.registry.workspaces.get(child.id)?.lifecycle).toBe("archived");
    expect(must(h.registry.integrations.get(integrationId)).status).toBe("merged");

    const inspected = await inspect(integrationId);
    expect(inspected.status).toBe("merged");
    expect(inspected.workspacePresent).toBe(false);
    expect(inspected.baseRevision).toBe(child.baseRevision);
    expect(inspected.outcome?.applied).toBe(true);
  });

  it("reports the recorded outcome again and removes nothing twice", async () => {
    await writeFileAt(h.repo, "a.txt", "a\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf();
    await writeFileAt(child.path, "a.txt", "worker\n");
    const integrationId = must((await retain(child)).integrationId);
    await integrate(integrationId);
    const parentAfter = await repoFacts(parent.path);

    const again = await integrate(integrationId);

    expect(again.idempotent).toBe(true);
    expect(again.status).toBe("merged");
    expect(again.applied).toBe(true);
    expect(again.removedPath).toBeNull();
    expect(await repoFacts(parent.path)).toEqual(parentAfter);
    expect(existsSync(child.path)).toBe(false);
  });

  it("keeps the child, the changeset and the snapshot ref on a conflict", async () => {
    await writeFileAt(h.repo, "f.txt", "one\ntwo\nthree\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf();
    await writeFileAt(child.path, "f.txt", "WORKER\ntwo\nthree\n");
    const integrationId = must((await retain(child)).integrationId);
    await writeFileAt(parent.path, "f.txt", "PARENT\ntwo\nthree\n");
    const parentBefore = await repoFacts(parent.path);

    const decided = await integrate(integrationId);

    expect(decided.status).toBe("conflict");
    expect(decided.applied).toBe(false);
    expect(decided.conflictPaths).toEqual(["f.txt"]);
    expect(decided.recoveryActions).toEqual(["inspect", "retry", "discard"]);
    expect(decided.removedPath).toBeNull();

    expect(existsSync(child.path)).toBe(true);
    expect(await refExists(snapshotRef(child.id))).toBe(true);
    // The result trees stay pinned: a retry reconciles them, an aggressive gc must not prune them.
    expect(await refExists(changesetRef(integrationId))).toBe(true);
    expect(await loadChangesetRecord(h.stateDir, integrationId)).not.toBeNull();
    expect(await repoFacts(parent.path)).toEqual(parentBefore);
    expect(await readText(parent.path, "f.txt")).toBe("PARENT\ntwo\nthree\n");
  });

  it("returns the durable merge when the child removal is refused, and cleans up later", async () => {
    await writeFileAt(h.repo, "a.txt", "a\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf();
    await writeFileAt(child.path, "a.txt", "worker\n");
    const integrationId = must((await retain(child)).integrationId);
    // An edit newer than the capture makes the child unrecoverable, so it cannot be removed.
    await writeFileAt(child.path, "a.txt", "worker, newer\n");

    const decided = await integrate(integrationId);

    expect(decided.status).toBe("merged");
    expect(decided.applied).toBe(true);
    expect(decided.removedPath).toBeNull();
    expect(decided.childRetainedReason).toContain("child-changed");
    expect(decided.idempotent).toBe(false);
    expect(await readText(parent.path, "a.txt")).toBe("worker\n");
    expect(await readText(child.path, "a.txt")).toBe("worker, newer\n");
    expect(existsSync(child.path)).toBe(true);
    expect(await refExists(snapshotRef(child.id))).toBe(true);
    expect(must(h.registry.integrations.get(integrationId)).status).toBe("merged");
    // The persisted outcome stays truthful: the child was not removed.
    expect((await inspect(integrationId)).outcome?.cleanup.workspace).toBe("retained");

    // The obstacle is gone: the repeated call removes the child once and reports it.
    await writeFileAt(child.path, "a.txt", "worker\n");
    const again = await integrate(integrationId);
    expect(again.idempotent).toBe(true);
    expect(again.applied).toBe(true);
    expect(again.status).toBe("merged");
    expect(again.removedPath).toBe(child.path);
    expect(again.childRetainedReason).toBeNull();
    expect(existsSync(child.path)).toBe(false);
    expect(await refExists(snapshotRef(child.id))).toBe(false);
    expect((await inspect(integrationId)).outcome?.cleanup.workspace).toBe("removed");
    expect(await readText(parent.path, "a.txt")).toBe("worker\n");

    const third = await integrate(integrationId);
    expect(third.removedPath).toBeNull();
    expect(third.childRetainedReason).toBeNull();
    expect(h.registry.journal.list({ operation: "workspace_child_remove" }).length).toBe(1);
  });

  it("reports the durable merge again while a live lease keeps the child", async () => {
    await writeFileAt(h.repo, "a.txt", "a\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf();
    await writeFileAt(child.path, "a.txt", "worker\n");
    const integrationId = must((await retain(child)).integrationId);
    await writeFileAt(child.path, "a.txt", "worker, newer\n");
    await integrate(integrationId);

    // The edit is reverted, but a live lease now owns the child.
    await writeFileAt(child.path, "a.txt", "worker\n");
    const lease = acquireLease(
      child.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );
    let leased: Awaited<ReturnType<typeof integrate>>;
    try {
      leased = await integrate(integrationId);
    } finally {
      releaseLease(child.id, lease.generation, { dbPath: h.registry.dbPath });
    }

    expect(leased.idempotent).toBe(true);
    expect(leased.status).toBe("merged");
    expect(leased.applied).toBe(true);
    expect(leased.removedPath).toBeNull();
    expect(leased.childRetainedReason).toContain("active-lease");
    expect(existsSync(child.path)).toBe(true);
    expect(await readText(parent.path, "a.txt")).toBe("worker\n");
    expect((await inspect(integrationId)).outcome?.cleanup.workspace).toBe("retained");

    // The lease is gone: the same call now removes the child.
    const released = await integrate(integrationId);
    expect(released.removedPath).toBe(child.path);
    expect(released.childRetainedReason).toBeNull();
    expect(existsSync(child.path)).toBe(false);
    expect((await inspect(integrationId)).outcome?.cleanup.workspace).toBe("removed");
  });

  it("pins the retained result so gc cannot prune it before a late integrate", async () => {
    await writeFileAt(h.repo, "a.txt", "a\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf();
    await writeFileAt(child.path, "a.txt", "worker\n");
    const integrationId = must((await retain(child)).integrationId);
    const ref = changesetRef(integrationId);
    const record = must(await loadChangesetRecord(h.stateDir, integrationId));

    expect(await refExists(ref)).toBe(true);
    expect((await git(h.repo, ["rev-parse", `${ref}^{tree}`])).trim()).toBe(
      record.descriptor.resultTreeHash,
    );

    await git(h.repo, ["gc", "--prune=now", "--quiet"]);

    const decided = await integrate(integrationId);

    expect(decided.status).toBe("merged");
    expect(decided.applied).toBe(true);
    expect(await readText(parent.path, "a.txt")).toBe("worker\n");
    // The durable merge no longer needs the pin.
    expect(await refExists(ref)).toBe(false);
  });

  it("leaves everything intact while another writer of the parent is in flight", async () => {
    await writeFileAt(h.repo, "a.txt", "a\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf();
    await writeFileAt(child.path, "a.txt", "worker\n");
    const integrationId = must((await retain(child)).integrationId);
    const running = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
      executionStatus: "running",
    });
    const parentBefore = await repoFacts(parent.path);

    const decided = await integrate(integrationId);

    expect(decided.status).toBe("pending");
    expect(decided.applied).toBe(false);
    expect(decided.recoveryActions).toEqual(["inspect"]);
    expect(existsSync(child.path)).toBe(true);
    expect(await refExists(snapshotRef(child.id))).toBe(true);
    expect(await repoFacts(parent.path)).toEqual(parentBefore);

    // Once the other writer is done, the same integration goes through.
    h.registry.delegations.setExecutionStatus(running.id, "succeeded");
    const retried = await integrate(integrationId);
    expect(retried.status).toBe("merged");
    expect(existsSync(child.path)).toBe(false);
  });

  it("never integrates a verify child's source edits, but keeps them for diagnosis", async () => {
    await writeFileAt(h.repo, "src.ts", "one\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf("verify");
    await writeFileAt(child.path, "src.ts", "two\n");
    const retained = await retain(child);
    const integrationId = must(retained.integrationId);
    expect(retained.files.conflicts).toEqual(["src.ts"]);
    const parentBefore = await repoFacts(parent.path);

    const decided = await integrate(integrationId);

    expect(decided.status).toBe("failed");
    expect(decided.applied).toBe(false);
    expect(decided.unexpectedChanges.map((change) => change.path)).toEqual(["src.ts"]);
    expect(existsSync(child.path)).toBe(true);
    expect(await refExists(snapshotRef(child.id))).toBe(true);
    expect(await repoFacts(parent.path)).toEqual(parentBefore);
    expect(await readText(child.path, "src.ts")).toBe("two\n");

    // Discarding is the way out: the diagnosis data goes with the explicit decision.
    const dropped = await discard(integrationId);
    expect(dropped.status).toBe("discarded");
    expect(dropped.removedPath).toBe(child.path);
    expect(existsSync(child.path)).toBe(false);
    expect(await refExists(snapshotRef(child.id))).toBe(false);
  });

  it("integrates two children of one parent one after the other", async () => {
    await writeFileAt(h.repo, "shared.txt", "base\n");
    await commitAll(h.repo, "seed");
    const first = await childOf();
    await writeFileAt(first.child.path, "one.txt", "first\n");
    const firstIntegration = must((await retain(first.child)).integrationId);

    const secondDelegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: first.parent.id,
      executionStatus: "succeeded",
    });
    const secondChild = must(
      await createChildWorkspace(
        h.context({
          parentWorkspaceId: first.parent.id,
          role: "worker",
          delegationId: secondDelegation.id,
        }),
      ),
    );
    await writeFileAt(secondChild.path, "two.txt", "second\n");
    const secondIntegration = must((await retain(secondChild)).integrationId);

    const firstDecision = await integrate(firstIntegration);
    const secondDecision = await integrate(secondIntegration);

    expect(firstDecision.status).toBe("merged");
    expect(secondDecision.status).toBe("merged");
    expect(await readText(first.parent.path, "one.txt")).toBe("first\n");
    expect(await readText(first.parent.path, "two.txt")).toBe("second\n");
    expect(existsSync(first.child.path)).toBe(false);
    expect(existsSync(secondChild.path)).toBe(false);
    expect(await refExists(snapshotRef(first.child.id))).toBe(false);
    expect(await refExists(snapshotRef(secondChild.id))).toBe(false);
  });
});

describe("decisions while a continued attempt runs", () => {
  /** A retained worker whose delegation is running again in its own child worktree. */
  async function continuedChild(status: "queued" | "running" | "succeeded") {
    await writeFileAt(h.repo, "a.txt", "a\n");
    await commitAll(h.repo, "seed");
    const fixture = await childOf();
    await writeFileAt(fixture.child.path, "a.txt", "worker\n");
    const integrationId = must((await retain(fixture.child)).integrationId);
    h.registry.delegations.setExecutionStatus(fixture.delegationId, status);
    return { ...fixture, integrationId };
  }

  it.each(["queued", "running"] as const)(
    "refuses integrate and discard while the delegation is %s, changing nothing",
    async (status) => {
      const { parent, child, delegationId, integrationId } = await continuedChild(status);
      const parentBefore = await repoFacts(parent.path);
      const primaryBefore = await repoFacts(h.repo);

      const integrated = await integrate(integrationId);
      const dropped = await discard(integrationId);

      for (const refused of [integrated, dropped]) {
        expect(refused.refusedReason).toContain(delegationId);
        expect(refused.refusedReason).toContain(status);
        expect(refused.refusedReason).toMatch(/nothing was/);
        // The advice promises only what is observed: a cancellation alone reports nothing.
        expect(refused.refusedReason).toContain(
          "continue the same task again and let it finish, so a terminal result is recorded; a cancellation alone is not observed",
        );
        expect(refused.applied).toBe(false);
        expect(refused.removedPath).toBeNull();
        expect(refused.status).toBe("pending");
        expect(refused.idempotent).toBe(false);
      }
      expect(integrated.action).toBe("integrate");
      expect(dropped.action).toBe("discard");

      expect(must(h.registry.integrations.get(integrationId)).status).toBe("pending");
      expect(await repoFacts(parent.path)).toEqual(parentBefore);
      expect(await repoFacts(h.repo)).toEqual(primaryBefore);
      expect(await readText(parent.path, "a.txt")).toBe("a\n");
      expect(existsSync(child.path)).toBe(true);
      expect(await refExists(snapshotRef(child.id))).toBe(true);
      expect(await refExists(changesetRef(integrationId))).toBe(true);
      expect(await loadChangesetRecord(h.stateDir, integrationId)).not.toBeNull();

      // Inspecting a retained result stays allowed while the attempt runs.
      const inspected = await inspect(integrationId);
      expect(inspected.status).toBe("pending");
      expect(inspected.workspacePresent).toBe(true);
      expect(inspected.files.changed).toContain("a.txt");
      expect(inspected.recoveryActions).toEqual(["inspect", "retry", "discard"]);
    },
  );

  it.each(["integrate", "discard"] as const)(
    "refuses %s when the delegation turned running after the first check",
    async (action) => {
      const { parent, child, delegationId, integrationId } = await continuedChild("succeeded");
      const parentBefore = await repoFacts(parent.path);

      // The cheap liveness check runs synchronously, before the decision's first await, so marking
      // the delegation running right after the call starts is a continuation that won the race
      // after that check: only the re-check under the parent lock can still see it.
      const pending = action === "integrate" ? integrate(integrationId) : discard(integrationId);
      h.registry.delegations.setExecutionStatus(delegationId, "running");
      const refused = await pending;

      expect(refused.refusedReason).toContain(delegationId);
      expect(refused.refusedReason).toContain("running");
      expect(refused.applied).toBe(false);
      expect(refused.removedPath).toBeNull();
      expect(refused.status).toBe("pending");
      expect(await repoFacts(parent.path)).toEqual(parentBefore);
      expect(existsSync(child.path)).toBe(true);
      expect(await refExists(snapshotRef(child.id))).toBe(true);
      expect(await refExists(changesetRef(integrationId))).toBe(true);
      expect(must(h.registry.integrations.get(integrationId)).status).toBe("pending");
      expect(await loadChangesetRecord(h.stateDir, integrationId)).not.toBeNull();
    },
  );

  it("names the integration's own status, not the delegation's newer one", async () => {
    const { child, delegationId, integrationId } = await continuedChild("running");
    // The parent already decided this older integration while a newer result of the same
    // delegation is pending, so the delegation records `pending` and this one is `discarded`.
    h.registry.integrations.setStatus(integrationId, "discarded");
    h.registry.delegations.setIntegrationStatus(delegationId, "pending");

    const dropped = await discard(integrationId);

    expect(dropped.refusedReason).toContain(integrationId);
    expect(dropped.refusedReason).toContain("stays discarded");
    expect(dropped.refusedReason).not.toContain("stays pending");
    expect(dropped.status).toBe("discarded");
    expect(existsSync(child.path)).toBe(true);
  });

  it("decides once the continued attempt finished", async () => {
    const { child, delegationId, integrationId } = await continuedChild("running");
    expect((await integrate(integrationId)).refusedReason).not.toBeNull();
    expect(existsSync(child.path)).toBe(true);

    h.registry.delegations.setExecutionStatus(delegationId, "succeeded");
    const decided = await integrate(integrationId);

    expect(decided.refusedReason).toBeNull();
    expect(decided.status).toBe("merged");
    expect(decided.applied).toBe(true);
    expect(existsSync(child.path)).toBe(false);
  });
});

describe("discardRetained", () => {
  it("drops the changeset and removes the child, leaving the parent byte-identical", async () => {
    await writeFileAt(h.repo, "a.txt", "a\n");
    await commitAll(h.repo, "seed");
    const { parent, child } = await childOf();
    await writeFileAt(child.path, "a.txt", "worker\n");
    await writeFileAt(child.path, "extra.txt", "extra\n");
    const integrationId = must((await retain(child)).integrationId);
    const parentBefore = await repoFacts(parent.path);
    const primaryBefore = await repoFacts(h.repo);

    const dropped = await discard(integrationId);

    expect(dropped.status).toBe("discarded");
    expect(dropped.applied).toBe(false);
    expect(dropped.removedPath).toBe(child.path);
    expect(await repoFacts(parent.path)).toEqual(parentBefore);
    expect(await repoFacts(h.repo)).toEqual(primaryBefore);
    expect(await readText(parent.path, "a.txt")).toBe("a\n");
    expect(existsSync(child.path)).toBe(false);
    expect(await refExists(snapshotRef(child.id))).toBe(false);
    expect(await refExists(changesetRef(integrationId))).toBe(false);
    expect(h.registry.workspaces.get(child.id)?.lifecycle).toBe("archived");
    expect(must(h.registry.integrations.get(integrationId)).status).toBe("discarded");

    const inspected = await inspect(integrationId);
    expect(inspected.retained).toBe(false);
    expect(inspected.status).toBe("discarded");
    expect(inspected.workspacePresent).toBe(false);
    await expect(stat(inspected.changesetPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("is idempotent when the decision is repeated", async () => {
    await writeFileAt(h.repo, "a.txt", "a\n");
    await commitAll(h.repo, "seed");
    const { child } = await childOf();
    await writeFileAt(child.path, "a.txt", "worker\n");
    const integrationId = must((await retain(child)).integrationId);
    await discard(integrationId);
    const tombstones = h.registry.journal.list({ operation: "workspace_tombstone" }).length;

    const again = await discard(integrationId);

    expect(again.idempotent).toBe(true);
    expect(again.status).toBe("discarded");
    expect(again.removedPath).toBeNull();
    expect(h.registry.journal.list({ operation: "workspace_tombstone" }).length).toBe(tombstones);
    expect(existsSync(child.path)).toBe(false);
  });
});
