import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  archiveWorkspace,
  createRootWorkspace,
  removeWorkspace,
  suspendWorkspace,
} from "../../src/core/lifecycle/index.ts";
import type { WorkspaceRecord } from "../../src/core/types.ts";
import { type InstalledExtension, install } from "../../src/pi/extension.ts";
import { createManagerActions } from "../../src/pi/tui/index.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import {
  createFakeContext,
  createFakePi,
  createStubAdapter,
  type FakePi,
  runtimeState,
} from "./fake.ts";

let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;

beforeEach(async () => {
  fixture = await setupLifecycle();
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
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

interface Started {
  extension: InstalledExtension;
  pi: FakePi;
  ctx: ReturnType<typeof createFakeContext>;
}

async function start(settings: unknown = {}): Promise<Started> {
  const pi = createFakePi({ settings });
  installed = install(pi, { stateDir: fixture.stateDir });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { extension: installed, pi, ctx };
}

function commandHandler(pi: FakePi, name: string) {
  const command = pi.commands.get(name);
  if (command === undefined) throw new Error(`command not registered: ${name}`);
  return command.handler;
}

function transcript(ctx: ReturnType<typeof createFakeContext>): string {
  return ctx.notifications.map((notice) => notice.message).join("\n");
}

describe("/workspace-restore command", () => {
  it("lists archived workspaces with their recorded branch and revision", async () => {
    const workspace = await createWorkspace();
    await archive(workspace.id);
    const archived = fixture.registry.workspaces.get(workspace.id);
    expect(archived?.recoveryRevision).not.toBeNull();

    const { pi, ctx } = await start();
    await commandHandler(pi, "workspace-restore")("", ctx);

    const report = transcript(ctx);
    expect(report).toContain("archived workspaces");
    expect(report).toContain(workspace.displayName);
    expect(report).toContain(`branch=${workspace.branch}`);
    expect(report).toContain(`revision=${archived?.recoveryRevision}`);
    expect(report).toContain("/workspace-restore");
  });

  it("reports that nothing is archived instead of failing", async () => {
    const workspace = await createWorkspace();

    const { pi, ctx } = await start();
    await commandHandler(pi, "workspace-restore")("", ctx);

    expect(transcript(ctx)).toContain("no archived workspaces");
    expect(ctx.confirmCalls).toBe(0);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("rejects an unknown workspace name and lists the recorded candidates", async () => {
    const workspace = await createWorkspace();
    await archive(workspace.id);

    const { pi, ctx } = await start();
    await commandHandler(pi, "workspace-restore")("no-such-workspace", ctx);

    const report = transcript(ctx);
    expect(report).toContain('unknown workspace "no-such-workspace"');
    expect(report).toContain(workspace.displayName);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
  });

  it("restores an archived workspace whose directory is intact without a confirmation", async () => {
    const workspace = await createWorkspace();
    await archive(workspace.id);
    expect(existsSync(workspace.path)).toBe(true);

    const { pi, ctx } = await start();
    await commandHandler(pi, "workspace-restore")(workspace.displayName, ctx);

    expect(ctx.confirmCalls).toBe(0);
    expect(transcript(ctx)).toContain("restored workspace");
    const restored = fixture.registry.workspaces.get(workspace.id);
    expect(restored?.lifecycle).toBe("active");
    expect(restored?.branch).toBe(workspace.branch);
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("confirms before recreating a removed directory and changes nothing when declined", async () => {
    const workspace = await createWorkspace();
    await remove(workspace.id);
    expect(existsSync(workspace.path)).toBe(false);

    const { pi, ctx } = await start();
    ctx.answers.confirm = false;
    await commandHandler(pi, "workspace-restore")(workspace.id, ctx);

    expect(ctx.confirmCalls).toBe(1);
    expect(transcript(ctx)).toContain("cancelled");
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
    expect(existsSync(workspace.path)).toBe(false);

    ctx.answers.confirm = true;
    await commandHandler(pi, "workspace-restore")(workspace.id, ctx);

    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
    expect(existsSync(workspace.path)).toBe(true);
  });

  it("records the restore in the debug log when the runtime has debug enabled", async () => {
    const workspace = await createWorkspace();
    await archive(workspace.id);

    const { pi, ctx } = await start({ piWorkspaces: { debug: true } });
    await commandHandler(pi, "workspace-restore")(workspace.id, ctx);

    const lines = (await readFile(join(fixture.stateDir, "debug.log"), "utf8"))
      .trim()
      .split("\n")
      .filter((line) => line.includes(" restore "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(workspace.id);
    expect(lines[0]).toContain("outcome=restored");
  });
});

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

describe("/workspace-restore refusals", () => {
  it.each(REFUSALS)("surfaces the $code refusal with its reason", async (entry) => {
    const workspace = await entry.prepare();

    const { pi, ctx } = await start();
    ctx.answers.confirm = true;
    await commandHandler(pi, "workspace-restore")(workspace.id, ctx);

    const report = transcript(ctx);
    expect(report).toContain(`(${entry.code})`);
    expect(report).toContain(entry.reason);
    expect(report).not.toContain("restored workspace");
    if (entry.guidance) {
      expect(report).toContain("Continue in another workspace");
    } else {
      expect(report).not.toContain("Continue in another workspace");
    }
  });
});

describe("/workspace manager restore action", () => {
  function runtime() {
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
      config: fixture.config,
    });
  }

  it("restores the selected archived workspace and reports the outcome", async () => {
    const workspace = await createWorkspace();
    await archive(workspace.id);

    const actions = createManagerActions(runtime());
    const result = await actions.restoreWorkspace(workspace.id);

    expect(result.ok).toBe(true);
    expect(result.message).toContain("restored workspace");
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("reports a refusal as a readable message instead of throwing", async () => {
    const workspace = await createWorkspace();
    await suspendWorkspace({ ...fixture.context(), workspaceId: workspace.id });

    const actions = createManagerActions(runtime());
    const result = await actions.restoreWorkspace(workspace.id);

    expect(result.ok).toBe(false);
    expect(result.message).toContain("(not-archived)");
  });
});
