import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { maybeRunMergeCycle, releaseMergeCycle } from "../../lib/merge-cycle.ts";
import { commitAll, git, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

let fixture: LifecycleFixture;
let installed: InstalledExtension | null = null;

beforeEach(async () => {
  fixture = await setupLifecycle();
});

afterEach(async () => {
  const state = installed?.state();
  if (state?.repository != null) releaseMergeCycle(state.repository.primaryPath, state.sessionId);
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
  await fixture.cleanup();
});

async function startSession(): Promise<{ pi: FakePi; ctx: FakeContext }> {
  const pi = createFakePi({ settings: {} });
  installed = install(pi, { stateDir: fixture.stateDir });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  return { pi, ctx };
}

/** One committed change on the workspace's branch, ready to be merged into main. */
async function workOn(workspacePath: string): Promise<void> {
  await writeFileAt(workspacePath, "feature.txt", "work\n");
  await commitAll(workspacePath, "feature work");
}

/** The cycle for this session's project, forced so the test does not depend on the TTL window. */
async function runCycle(): Promise<Awaited<ReturnType<typeof maybeRunMergeCycle>>> {
  const state = installed?.state();
  if (state === null || state === undefined) throw new Error("no state");
  return await maybeRunMergeCycle({ state, force: true });
}

describe("merge cycle", () => {
  it("retires a worktree whose branch is merged into main, keeping its branch", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    await workOn(workspace.path);
    // Merge outside the session, then let the cycle look at the project.
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    const { ctx } = await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
    expect(
      ctx.notifications.some((notice) => notice.message.includes("cleaned 1 merged worktree")),
    ).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
    // The branch survives the removal.
    expect((await git(fixture.repo, ["branch", "--list", workspace.branch ?? ""])).trim()).not.toBe(
      "",
    );
  });

  it("does not hold session_start on the merge cycle (detached on the next tick)", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);

    const { ctx } = await startSession();
    // Session start already resolved while the detached cycle has not run yet.
    expect(existsSync(workspace.path)).toBe(true);
    expect(
      ctx.notifications.some((notice) => notice.message.includes("cleaned 1 merged worktree")),
    ).toBe(false);

    await new Promise<void>((resolve) => setImmediate(resolve));
    await runCycle();
    await Promise.resolve();
    expect(existsSync(workspace.path)).toBe(false);
    expect(
      ctx.notifications.some((notice) => notice.message.includes("cleaned 1 merged worktree")),
    ).toBe(true);
  });

  it("never retires a worktree that was born from main and has no work of its own", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("keeps a merged worktree that still has uncommitted changes", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await writeFileAt(workspace.path, "untracked.txt", "not committed\n");
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("keeps a worktree whose branch is not merged, and never touches a dirty primary checkout", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    await workOn(workspace.path);
    await writeFileAt(fixture.repo, "primary.txt", "dirty main\n");
    const headBefore = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await startSession();

    const outcome = await runCycle();

    expect(outcome?.removed).toEqual([]);
    expect(existsSync(workspace.path)).toBe(true);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(headBefore);
  });
});
