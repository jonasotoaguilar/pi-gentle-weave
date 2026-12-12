import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { previewCleanup } from "../../src/core/cleanup/index.ts";
import { defaultConfig } from "../../src/core/config.ts";
import { captureChangeset, captureSnapshot } from "../../src/core/git/index.ts";
import { createRootWorkspace } from "../../src/core/lifecycle/index.ts";
import { type ChangesetDescriptor, integrateChangeset } from "../../src/core/reconcile/index.ts";
import { openRegistry, type Registry } from "../../src/core/registry/index.ts";
import { writeFileAt } from "../core/git/helpers.ts";
import {
  createFixtureHarness,
  DIRTY_CASES,
  headRevision,
  indexEntries,
  statusEntries,
} from "./index.ts";

const harness = createFixtureHarness();
let registry: Registry | null = null;

afterEach(async () => {
  registry?.close();
  registry = null;
  await harness.cleanup();
});

describe("workspace lifecycle end to end", () => {
  it("creates, snapshots, reconciles and previews cleanup without touching the parent index", async () => {
    const fixture = await harness.repository({
      layout: "monorepo",
      dirty: true,
      oddFeatures: ["alpha", "beta"],
    });
    const stateDir = await harness.tempDir("pi-ws-fixture-state-");
    registry = openRegistry(join(stateDir, "registry.db"));
    const config = defaultConfig;

    const parentHead = await headRevision(fixture.repo);
    const parentIndex = await indexEntries(fixture.repo);
    const parentStatus = await statusEntries(fixture.repo);
    expect(parentStatus).toEqual(expect.arrayContaining(["?? dirty/untracked.txt"]));

    // 1. Provision a managed root workspace from the current parent revision.
    const workspace = await createRootWorkspace({
      repoPath: fixture.repo,
      registry,
      config,
      lockDir: stateDir,
      name: "integration",
    });
    expect(workspace.lifecycle).toBe("active");
    expect(workspace.provenance).toBe("manual");
    expect(workspace.path).not.toBe(fixture.repo);
    expect(existsSync(workspace.path)).toBe(true);
    expect(await headRevision(workspace.path)).toBe(parentHead);

    // 2. Snapshot the workspace before the worker starts.
    const snapshot = await captureSnapshot(workspace.path, { snapshotId: "snap-1" });
    const snapshotRecord = registry.snapshots.create({
      workspaceId: workspace.id,
      treeHash: snapshot.treeHash,
      commitHash: snapshot.commitHash,
      headRevision: snapshot.headRevision,
    });
    expect(snapshot.headRevision).toBe(parentHead);

    // A snapshot in the child never writes the parent checkout or its index.
    expect(await indexEntries(fixture.repo)).toEqual(parentIndex);
    expect(await headRevision(fixture.repo)).toBe(parentHead);
    expect(await statusEntries(fixture.repo)).toEqual(parentStatus);

    // 3. The worker edits inside its own workspace only.
    await writeFileAt(workspace.path, "packages/lib/src/routed.ts", "export const routed = 2;\n");
    await writeFileAt(workspace.path, "packages/lib/src/index.ts", "export const lib = 2;\n");
    const captured = await captureChangeset(workspace.path, snapshot.treeHash, {
      changesetId: "cs-1",
    });
    expect(captured.changes.map((change) => `${change.status}:${change.path}`).sort()).toEqual([
      "added:packages/lib/src/routed.ts",
      "modified:packages/lib/src/index.ts",
    ]);
    // Capture used a temporary index: the workspace keeps its own uncommitted edits.
    expect(await statusEntries(workspace.path)).toEqual([
      " M packages/lib/src/index.ts",
      "?? packages/lib/src/routed.ts",
    ]);
    expect(await indexEntries(fixture.repo)).toEqual(parentIndex);

    // 4. Reconcile the changeset into the primary checkout.
    const changeset: ChangesetDescriptor = {
      workspacePath: workspace.path,
      role: "worker",
      baseTreeHash: snapshot.treeHash,
      resultTreeHash: captured.resultTreeHash,
      baseRevision: workspace.baseRevision,
      changes: captured.changes,
      snapshotId: snapshotRecord.id,
    };
    const integrated = await integrateChangeset({
      repoPath: fixture.repo,
      parentWorkspaceId: workspace.id,
      changeset,
      registry,
      config,
      stateDir,
    });
    expect(integrated.failure).toBeNull();
    expect(integrated.applied).toBe(true);
    expect(integrated.conflictPaths).toEqual([]);
    expect([...integrated.changedPaths].sort()).toEqual([
      "packages/lib/src/index.ts",
      "packages/lib/src/routed.ts",
    ]);

    // Final contents: the worker result landed, nothing else moved, no commit was created.
    expect(await fixture.read("packages/lib/src/routed.ts")).toBe("export const routed = 2;\n");
    expect(await fixture.read("packages/lib/src/index.ts")).toBe("export const lib = 2;\n");
    expect(await headRevision(fixture.repo)).toBe(parentHead);
    expect(await fixture.read(DIRTY_CASES.staged)).toBe("staged change\n");
    expect(await fixture.read(DIRTY_CASES.unstaged)).toBe("unstaged change\n");
    expect(await fixture.read(DIRTY_CASES.untracked)).toBe("untracked\n");
    expect(existsSync(join(fixture.repo, DIRTY_CASES.deleted))).toBe(false);

    // The parent index keeps every pre-existing entry and gains exactly the integrated paths.
    const afterIndex = await indexEntries(fixture.repo);
    for (const [path, entry] of parentIndex) {
      if (path === "packages/lib/src/index.ts") continue;
      expect(afterIndex.get(path)).toBe(entry);
    }
    const routedEntry = afterIndex.get("packages/lib/src/routed.ts");
    expect(routedEntry).toBe(
      `100644 ${(await fixture.git(["rev-parse", `${integrated.mergedTreeHash}:packages/lib/src/routed.ts`])).trim()}`,
    );

    // The parent worktree keeps the untouched dirty cases.
    const afterStatus = await statusEntries(fixture.repo);
    for (const line of parentStatus) {
      expect(afterStatus).toContain(line);
    }
    expect(afterStatus).toEqual(
      expect.arrayContaining(["A  packages/lib/src/routed.ts", "M  packages/lib/src/index.ts"]),
    );

    // 5. Cleanup preview: a manual workspace is reported as protected and nothing is removed.
    registry.sessions.upsert({
      id: "sess-1",
      repositoryId: workspace.repositoryId,
      meaningful: true,
    });
    registry.associations.append({
      sessionId: "sess-1",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    const preview = await previewCleanup({
      registry,
      config,
      lockDir: stateDir,
      scope: "project",
      repoPath: fixture.repo,
      currentWorkspaceId: workspace.id,
    });
    expect(preview.groups).toHaveLength(1);
    const group = preview.groups[0];
    expect(group?.skippedRepos).toEqual([]);
    expect(group?.workspaces).toHaveLength(1);
    const plan = group?.workspaces[0];
    expect(plan?.id).toBe(workspace.id);
    expect(plan?.eligible).toBe(false);
    expect(plan?.action).toBe("none");
    expect(plan?.reasons).toEqual(
      expect.arrayContaining(["provenance:manual", "identity:identified", "current-workspace"]),
    );
    expect(plan?.sessions).toBe(1);
    expect(plan?.meaningfulSessions).toBe(1);
    expect(plan?.reclaimableBytes).toBeNull();
    expect(preview.totals).toMatchObject({
      repositories: 1,
      workspaces: 1,
      eligible: 0,
      protected: 1,
      sessions: 1,
      retirable: 0,
      archivable: 0,
    });

    // A preview mutates nothing: parent index, HEAD and the workspace all survive it.
    expect(await indexEntries(fixture.repo)).toEqual(afterIndex);
    expect(await headRevision(fixture.repo)).toBe(parentHead);
    expect(existsSync(workspace.path)).toBe(true);
    expect(registry.journal.listIncomplete()).toEqual([]);
  });
});
