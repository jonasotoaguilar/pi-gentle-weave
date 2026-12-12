import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkspaceConfig } from "../../lib/config.ts";
import {
  archiveWorkspace,
  createRootWorkspace,
  removeWorkspace,
  suspendWorkspace,
} from "../../lib/lifecycle/index.ts";
import { archivedRestoreCandidates } from "../../lib/restore.ts";
import { createManagerActions } from "../../lib/tui/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createStubAdapter, runtimeState } from "./fake.ts";

let fixture: LifecycleFixture;

beforeEach(async () => {
  fixture = await setupLifecycle();
});

afterEach(async () => {
  await fixture.cleanup();
});

async function createWorkspace(): Promise<WorkspaceRecord> {
  return await createRootWorkspace(fixture.context());
}

async function archive(workspaceId: string): Promise<void> {
  await archiveWorkspace({ ...fixture.context(), workspaceId });
}

async function remove(workspaceId: string): Promise<void> {
  await removeWorkspace({ ...fixture.context(), workspaceId });
}

/**
 * The runtime the panel runs in. Restore is reachable only through the panel now, so the tests
 * drive the same action the recovery row's `Enter` drives.
 */
function runtime(config: WorkspaceConfig = fixture.config) {
  const repository = fixture.registry.repositories.list()[0];
  if (repository === undefined) throw new Error("the fixture registered no repository");
  return runtimeState({
    adapter: createStubAdapter(),
    binding: { kind: "primary", primaryPath: fixture.repo },
    registry: fixture.registry,
    repository: {
      id: repository.id,
      commonDir: repository.commonDir,
      topLevel: fixture.repo,
      primaryPath: fixture.repo,
    },
    stateDir: fixture.stateDir,
    config,
  });
}

interface RefusalCase {
  code: string;
  reason: string;
  /** Whether the archived history is gone and the refusal offers continuation elsewhere. */
  guidance: boolean;
  /** The workspace the command names, set up however the refusal needs it. */
  prepare: () => Promise<WorkspaceRecord>;
}

/** A registry record archived directly, with neither a revision nor a branch to restore. */
async function archiveWithoutRecordedState(): Promise<WorkspaceRecord> {
  await createWorkspace();
  const repository = fixture.registry.repositories.list()[0];
  if (repository === undefined) throw new Error("the fixture registered no repository");
  return fixture.registry.workspaces.createIntent({
    repositoryId: repository.id,
    kind: "root",
    provenance: "manual",
    displayName: "no-recorded-state",
    namingSource: "manual",
    path: join(fixture.root, "no-recorded-state"),
    branch: null,
    baseRevision: null,
    lifecycle: "archived",
  });
}

const REFUSALS: readonly RefusalCase[] = [
  {
    code: "not-archived",
    reason: "not archived",
    guidance: false,
    prepare: async () => {
      const workspace = await createWorkspace();
      await suspendWorkspace({ ...fixture.context(), workspaceId: workspace.id });
      return workspace;
    },
  },
  {
    code: "no-recoverable-state",
    reason: "no recovery revision and no branch were recorded",
    guidance: true,
    prepare: archiveWithoutRecordedState,
  },
  {
    code: "revision-missing",
    reason: "no longer exists",
    guidance: true,
    prepare: async () => {
      const workspace = await createWorkspace();
      await archive(workspace.id);
      fixture.registry.workspaces.setRecoveryRevision(
        workspace.id,
        "0123456789abcdef0123456789abcdef01234567",
      );
      return workspace;
    },
  },
  {
    code: "uncommitted-work",
    reason: "holds uncommitted work",
    guidance: false,
    prepare: async () => {
      const workspace = await createWorkspace();
      await archive(workspace.id);
      await writeFile(join(workspace.path, "scratch.txt"), "uncommitted\n");
      return workspace;
    },
  },
  {
    code: "unknown-state",
    reason: "does not own",
    guidance: false,
    prepare: async () => {
      const workspace = await createWorkspace();
      await archive(workspace.id);
      await rm(workspace.path, { recursive: true, force: true });
      await mkdir(workspace.path, { recursive: true });
      return workspace;
    },
  },
  {
    code: "blocked",
    reason: "still pending",
    guidance: false,
    prepare: async () => {
      const workspace = await createWorkspace();
      await archive(workspace.id);
      fixture.registry.workspaces.setPendingMove(workspace.id, {
        toPath: join(fixture.root, "elsewhere"),
        toBranch: null,
      });
      return workspace;
    },
  },
  {
    code: "failed",
    reason: "could not be restored",
    guidance: false,
    prepare: async () => {
      const workspace = await createWorkspace();
      await remove(workspace.id);
      fixture.registry.workspaces.updatePath(workspace.id, workspace.path, {
        branch: "invalid..branch",
      });
      return workspace;
    },
  },
];

describe("archived restore candidates", () => {
  it("lists archived workspaces with their recorded branch and revision", async () => {
    const workspace = await createWorkspace();
    await archive(workspace.id);
    const archived = fixture.registry.workspaces.get(workspace.id);

    const candidates = archivedRestoreCandidates(
      fixture.registry,
      fixture.registry.repositories.list()[0]?.id ?? "",
    );

    const candidate = candidates.find((entry) => entry.workspace.id === workspace.id);
    expect(candidate?.branch).toBe(workspace.branch);
    expect(candidate?.revision).toBe(archived?.recoveryRevision);
  });

  it("reports nothing to restore instead of failing", async () => {
    await createWorkspace();

    expect(
      archivedRestoreCandidates(
        fixture.registry,
        fixture.registry.repositories.list()[0]?.id ?? "",
      ),
    ).toEqual([]);
  });
});

describe("panel restore action", () => {
  it("restores an archived workspace whose directory is intact", async () => {
    const workspace = await createWorkspace();
    await archive(workspace.id);
    expect(existsSync(workspace.path)).toBe(true);

    const result = await createManagerActions(runtime()).restoreWorkspace(workspace.id);

    expect(result.ok, result.message).toBe(true);
    expect(result.message).toContain("restored workspace");
    const restored = fixture.registry.workspaces.get(workspace.id);
    expect(restored?.lifecycle).toBe("active");
    expect(restored?.branch).toBe(workspace.branch);
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("recreates a removed directory through the same action", async () => {
    const workspace = await createWorkspace();
    await remove(workspace.id);
    expect(existsSync(workspace.path)).toBe(false);

    const result = await createManagerActions(runtime()).restoreWorkspace(workspace.id);

    expect(result.ok, result.message).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("reports an unknown workspace as a readable refusal", async () => {
    await createWorkspace();
    const result = await createManagerActions(runtime()).restoreWorkspace("no-such-workspace");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("could not restore workspace no-such-workspace");
  });

  it("records the restore in the debug log when the runtime has debug enabled", async () => {
    const workspace = await createWorkspace();
    await archive(workspace.id);

    await createManagerActions(runtime({ ...fixture.config, debug: true })).restoreWorkspace(
      workspace.id,
    );

    const lines = (await readFile(join(fixture.stateDir, "debug.log"), "utf8"))
      .trim()
      .split("\n")
      .filter((line) => line.includes(" restore "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(workspace.id);
    expect(lines[0]).toContain("outcome=restored");
  });
});

describe("panel restore refusals", () => {
  it.each(REFUSALS)("surfaces the $code refusal with its reason", async (entry) => {
    const workspace = await entry.prepare();

    const result = await createManagerActions(runtime()).restoreWorkspace(workspace.id);

    expect(result.ok).toBe(false);
    expect(result.message).toContain(`(${entry.code})`);
    expect(result.message).toContain(entry.reason);
    expect(result.message).not.toContain("restored workspace");
    if (entry.guidance) {
      expect(result.message).toContain("Continue in another workspace");
    } else {
      expect(result.message).not.toContain("Continue in another workspace");
    }
  });
});
