import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createChildWorkspace, createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { maybeRunMergeCycle, releaseMergeCycle } from "../../lib/merge-cycle.ts";
import { workspaceTags } from "../../lib/odd/index.ts";
import { acquireLease, processStartMarker, releaseLease } from "../../lib/registry/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { commitAll, git, makeRepo, writeFileAt } from "../core/git/helpers.ts";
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
async function workOn(workspacePath: string, file = "feature.txt"): Promise<void> {
  await writeFileAt(workspacePath, file, "work\n");
  await commitAll(workspacePath, "feature work");
}

const ODD_PATH = "odd/tasks/feature.md";

function oddMarkdown(statuses: readonly string[]): string {
  return [
    "# Feature",
    "",
    "## Specs",
    "",
    "- S1: something",
    "",
    "## Tasks",
    "",
    "| ID | Specs | Work | Route | Status |",
    "|---|---|---|---|---|",
    ...statuses.map((status, index) => `| T${index + 1} | S1 | work | inline | ${status} |`),
    "",
  ].join("\n");
}

async function associateOdd(workspace: WorkspaceRecord, statuses: readonly string[]) {
  fixture.registry.workspaces.setOdd(workspace.id, {
    primaryOdd: { path: ODD_PATH, aliases: [] },
    activeOdd: ODD_PATH,
  });
  await writeFileAt(workspace.path, ODD_PATH, oddMarkdown(statuses));
  await commitAll(workspace.path, "record ODD progress");
}

/** A workspace with a committed change and a completed ODD, ready to be merged into main. */
async function completedWork(): Promise<WorkspaceRecord> {
  const workspace = await createRootWorkspace(fixture.context());
  await associateOdd(workspace, ["done", "done"]);
  await workOn(workspace.path);
  return workspace;
}

/** A completed workspace in an arbitrary repository (the second registered project). */
async function completedWorkIn(
  repoPath: string,
  name: string,
  featureFile = "feature.txt",
): Promise<WorkspaceRecord> {
  const workspace = await createRootWorkspace(fixture.context({ repoPath, name }));
  await associateOdd(workspace, ["done", "done"]);
  await workOn(workspace.path, featureFile);
  return workspace;
}

/** A second, independent repository registered alongside the fixture repository. */
async function secondRepo(): Promise<{ root: string; repo: string }> {
  const second = await makeRepo();
  await commitAll(second.repo, "second base");
  return second;
}

/** Start a session whose detached startup cycle is stubbed out, so the test drives the real cycle. */
async function startSessionWithoutDetachedCycle(recordedCwd = fixture.repo): Promise<{
  pi: FakePi;
  ctx: FakeContext;
}> {
  const pi = createFakePi({ settings: {} });
  installed = install(pi, {
    stateDir: fixture.stateDir,
    mergeCycle: async () => ({ fetched: false, fastForwarded: false, removed: [] }),
  });
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { pi, ctx };
}

/** The real cycle for the installed session, with an injectable clock for TTL checks. */
async function runCycleAt(
  now: () => number,
  force = false,
): Promise<Awaited<ReturnType<typeof maybeRunMergeCycle>>> {
  const state = installed?.state();
  if (state === null || state === undefined) throw new Error("no state");
  return await maybeRunMergeCycle({ state, force, now });
}

function bulletOddMarkdown(taskLines: readonly string[]): string {
  return [
    "# Feature",
    "",
    "## Specs",
    "",
    "- **S1** — something",
    "",
    "## Tasks",
    "",
    ...taskLines.map((line, index) => `- T${index + 1} [x] S1 — work ${index + 1}. ${line}`),
    "",
  ].join("\n");
}

async function workspaceWithBulletOdd(taskLines: readonly string[]): Promise<WorkspaceRecord> {
  const workspace = await createRootWorkspace(fixture.context());
  fixture.registry.workspaces.setOdd(workspace.id, {
    primaryOdd: { path: ODD_PATH, aliases: [] },
    activeOdd: ODD_PATH,
  });
  await writeFileAt(workspace.path, ODD_PATH, bulletOddMarkdown(taskLines));
  await commitAll(workspace.path, "record ODD progress");
  await workOn(workspace.path);
  return workspace;
}

/** The cycle for this session's project, forced so the test does not depend on the TTL window. */
async function runCycle(): Promise<Awaited<ReturnType<typeof maybeRunMergeCycle>>> {
  const state = installed?.state();
  if (state === null || state === undefined) throw new Error("no state");
  return await maybeRunMergeCycle({ state, force: true });
}

describe("merge cycle", () => {
  it("retires a worktree whose branch is merged into main and whose ODD is finished, keeping branch and sessions", async () => {
    const workspace = await completedWork();
    const session = fixture.registry.sessions.upsert({
      id: "session-merge",
      repositoryId: workspace.repositoryId,
      name: "merged conversation",
    });
    fixture.registry.associations.append({
      sessionId: session.id,
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    const { ctx } = await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
    expect(
      ctx.notifications.some((notice) => notice.message.includes("cleaned 1 merged worktree")),
    ).toBe(true);
    const record = fixture.registry.workspaces.get(workspace.id);
    expect(record?.lifecycle).toBe("archived");
    expect(record?.closed).toBe(true);
    // The branch survives the removal.
    expect((await git(fixture.repo, ["branch", "--list", workspace.branch ?? ""])).trim()).not.toBe(
      "",
    );
    // Session associations and the ODD record remain under the closed workspace.
    expect(fixture.registry.associations.currentWorkspaceForSession(session.id)).toBe(workspace.id);
    expect(record?.primaryOdd?.path).toBe(ODD_PATH);
  });

  it("does not hold session_start on the merge cycle (detached on the next tick)", async () => {
    const workspace = await completedWork();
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

  it("detects squash-merged and rebased work as already in local main", async () => {
    const squash = await completedWork();
    await git(fixture.repo, ["merge", "--squash", squash.branch ?? ""]);
    await commitAll(fixture.repo, "squash merge");
    const { ctx } = await startSession();
    await runCycle();
    expect(existsSync(squash.path)).toBe(false);
    expect(ctx.notifications.some((notice) => notice.message.includes("cleaned"))).toBe(true);

    const rebased = await createRootWorkspace(fixture.context());
    await associateOdd(rebased, ["done", "done"]);
    await writeFileAt(rebased.path, "rebased.txt", "rebased work\n");
    await commitAll(rebased.path, "rebased work");
    // The same final content lands on main through a rewritten commit (no ancestry).
    await writeFileAt(fixture.repo, "rebased.txt", "rebased work\n");
    await commitAll(fixture.repo, "rebased work on main");
    await runCycle();
    expect(existsSync(rebased.path)).toBe(false);
  });

  it("compares against local main even when origin/HEAD exists", async () => {
    const workspace = await completedWork();
    const old = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repo, ["update-ref", "refs/remotes/origin/main", old]);
    await git(fixture.repo, [
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
  });

  it("never retires a worktree that was born from main and has no work of its own", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("does not auto-close a merged branch with no associated ODD or with pending ODD tasks", async () => {
    const noOdd = await createRootWorkspace(fixture.context());
    await workOn(noOdd.path);
    await git(fixture.repo, ["merge", "--ff-only", noOdd.branch ?? ""]);

    const pending = await createRootWorkspace(fixture.context());
    await associateOdd(pending, ["done", "todo"]);
    await workOn(pending.path);
    await git(fixture.repo, ["merge", "--ff-only", pending.branch ?? ""]);

    await startSession();
    await runCycle();

    expect(existsSync(noOdd.path)).toBe(true);
    expect(existsSync(pending.path)).toBe(true);
    expect(fixture.registry.workspaces.get(noOdd.id)?.closed).toBe(false);
    expect(fixture.registry.workspaces.get(pending.id)?.closed).toBe(false);
  });

  it("keeps a merged worktree that still has uncommitted changes", async () => {
    const workspace = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await writeFileAt(workspace.path, "untracked.txt", "not committed\n");
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("keeps a merged worktree with a live lease or active isolated child", async () => {
    const leased = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", leased.branch ?? ""]);
    const lease = acquireLease(
      leased.id,
      {
        sessionId: "other-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: fixture.registry.dbPath },
    );

    const parent = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", parent.branch ?? ""]);
    const delegation = fixture.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const child = await createChildWorkspace(
      fixture.context({
        parentWorkspaceId: parent.id,
        role: "worker",
        delegationId: delegation.id,
      }),
    );
    if (child === null) throw new Error("child was not created");

    try {
      await startSession();
      await runCycle();

      expect(existsSync(leased.path)).toBe(true);
      expect(existsSync(parent.path)).toBe(true);
    } finally {
      releaseLease(leased.id, lease.generation, { dbPath: fixture.registry.dbPath });
    }
  });

  it("keeps a merged worktree with a retained pending integration", async () => {
    const workspace = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    fixture.registry.integrations.create({ workspaceId: workspace.id, status: "pending" });

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
  });

  it("keeps a worktree whose branch is not merged, and never touches a dirty primary checkout", async () => {
    const workspace = await completedWork();
    const headBefore = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await writeFileAt(fixture.repo, "primary.txt", "dirty main\n");
    await startSession();

    const outcome = await runCycle();

    expect(outcome?.removed).toEqual([]);
    expect(existsSync(workspace.path)).toBe(true);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(headBefore);
  });

  it("auto-closes a finished current-format ODD whose branch is merged and tags it close", async () => {
    const workspace = await workspaceWithBulletOdd([
      "Route: inline. Commit: `abc1234`",
      "Route: inline. Commit: `def5678`",
    ]);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
    const record = fixture.registry.workspaces.get(workspace.id);
    expect(record?.closed).toBe(true);
    const tags = await workspaceTags(record ?? workspace, { repositoryPath: fixture.repo });
    expect(tags.close).toBe(true);
    expect(tags.finished).toBe(true);
    expect(tags.tags).toEqual(["close", "finished"]);
  });

  it("does not auto-close a checked task without a commit SHA even when its branch is merged", async () => {
    const workspace = await workspaceWithBulletOdd(["Route: inline. Commit: pending"]);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    const tags = await workspaceTags(fixture.registry.workspaces.get(workspace.id) ?? workspace, {
      repositoryPath: fixture.repo,
    });
    expect(tags.finished).toBe(false);
  });

  it("keeps a finished commit-hash ODD open until its commits and branch are merged in local main", async () => {
    const workspace = await workspaceWithBulletOdd([
      "Route: inline. Commit: `abc1234`",
      "Route: inline. Commit: `def5678`",
    ]);
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    const record = fixture.registry.workspaces.get(workspace.id) ?? workspace;
    expect((await workspaceTags(record)).finished).toBe(true);
    expect((await workspaceTags(record)).close).toBe(false);
  });

  it("auto-closes a squash-merged current-format ODD by content equivalence", async () => {
    const workspace = await workspaceWithBulletOdd(["Route: inline. Commit: `abc1234`"]);
    await git(fixture.repo, ["merge", "--squash", workspace.branch ?? ""]);
    await commitAll(fixture.repo, "squash merge");
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
  });

  it("forces a fetch and merge cycle at session start and after a bash merge tool result", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const pi = createFakePi({ settings: {} });
    installed = install(pi, {
      stateDir: fixture.stateDir,
      mergeCycle: async (input) => {
        calls.push({ ...input });
        return { fetched: false, fastForwarded: false, removed: [] };
      },
    });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls[0]).toMatchObject({ force: true, fetch: true });
    calls.length = 0;

    await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: "bash-merge",
        input: { command: "gh pr merge 29 --merge" },
        content: [{ type: "text", text: "merged" }],
        isError: false,
      },
      ctx,
    );
    expect(calls[0]).toMatchObject({ force: true, fetch: true });
  });

  it("closes a finished merged worktree from a second registered repository and reports it once", async () => {
    const second = await secondRepo();
    try {
      const foreign = await completedWorkIn(second.repo, "second-workspace");
      await git(second.repo, ["merge", "--ff-only", foreign.branch ?? ""]);
      const { ctx } = await startSession();
      await runCycle();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(existsSync(foreign.path)).toBe(false);
      expect(fixture.registry.workspaces.get(foreign.id)?.closed).toBe(true);
      const cleaned = ctx.notifications.filter((notice) => notice.message.includes("cleaned"));
      expect(cleaned).toHaveLength(1);
      expect(cleaned[0]?.message).toContain(foreign.displayName);
    } finally {
      await rm(second.root, { recursive: true, force: true });
    }
  });

  it("aggregates removed names across repositories once and skips only this session's own workspace", async () => {
    const own = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", own.branch ?? ""]);
    const second = await secondRepo();
    try {
      const foreign = await completedWorkIn(second.repo, "second-workspace");
      await git(second.repo, ["merge", "--ff-only", foreign.branch ?? ""]);
      // The session is bound inside its own finished workspace: that one is skipped, the
      // other repository's finished workspace is not.
      await startSessionWithoutDetachedCycle(own.path);
      const outcome = await runCycle();

      expect(outcome?.removed).toEqual([foreign.displayName]);
      expect(existsSync(own.path)).toBe(true);
      expect(fixture.registry.workspaces.get(own.id)?.closed).toBe(false);
      expect(existsSync(foreign.path)).toBe(false);
      expect(fixture.registry.workspaces.get(foreign.id)?.closed).toBe(true);
    } finally {
      await rm(second.root, { recursive: true, force: true });
    }
  });

  it("detects a merge-commit PR on the remote principal when local main lags and the primary checkout is dirty", async () => {
    const workspace = await completedWork();
    const base = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repo, ["merge", "--no-ff", workspace.branch ?? "", "-m", "merge PR"]);
    const mergedMain = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repo, ["reset", "--hard", base]);
    await git(fixture.repo, ["update-ref", "refs/remotes/origin/main", mergedMain]);
    await writeFileAt(fixture.repo, "primary-dirty.txt", "dirty\n");

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
    // The primary checkout is never moved or cleaned by the proof.
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(base);
    expect(existsSync(`${fixture.repo}/primary-dirty.txt`)).toBe(true);
  });

  it("detects a squash-merged PR on the remote principal when local main lags and the primary checkout is detached", async () => {
    const workspace = await completedWork();
    const base = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repo, ["merge", "--squash", workspace.branch ?? ""]);
    await commitAll(fixture.repo, "squash merge PR");
    const squashMain = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repo, ["update-ref", "refs/remotes/origin/main", squashMain]);
    await git(fixture.repo, ["reset", "--hard", base]);
    await git(fixture.repo, ["checkout", "--detach", "HEAD"]);

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(base);
    expect((await git(fixture.repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("HEAD");
  });

  it("never closes an unmerged branch when the remote principal is ahead with unrelated work", async () => {
    const workspace = await completedWork();
    const base = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await writeFileAt(fixture.repo, "unrelated.txt", "unrelated\n");
    await commitAll(fixture.repo, "unrelated main work");
    const remoteMain = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repo, ["reset", "--hard", base]);
    await git(fixture.repo, ["update-ref", "refs/remotes/origin/main", remoteMain]);

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("keeps the TTL window per repository and shares one in-flight run per repository", async () => {
    const second = await secondRepo();
    try {
      const first = await completedWorkIn(second.repo, "second-workspace", "first.txt");
      await git(second.repo, ["merge", "--ff-only", first.branch ?? ""]);
      await startSessionWithoutDetachedCycle();
      const t0 = 1_700_000_000_000;
      const forced = await runCycleAt(() => t0, true);
      expect(forced?.removed).toEqual([first.displayName]);
      expect(existsSync(first.path)).toBe(false);

      const later = await completedWorkIn(second.repo, "second-later", "later.txt");
      await git(second.repo, ["merge", "--ff-only", later.branch ?? ""]);
      // Within the five-minute window the second repository is not re-checked.
      expect(await runCycleAt(() => t0 + 60_000)).toBeNull();
      expect(existsSync(later.path)).toBe(true);
      // Past the window it is checked again, and two concurrent callers share the run.
      const [a, b] = await Promise.all([
        runCycleAt(() => t0 + 6 * 60_000),
        runCycleAt(() => t0 + 6 * 60_000),
      ]);
      expect(a?.removed).toEqual([later.displayName]);
      expect(b?.removed).toEqual([later.displayName]);
      expect(existsSync(later.path)).toBe(false);
    } finally {
      await rm(second.root, { recursive: true, force: true });
    }
  });

  it("does not close on the listed-SHA proof alone when later workspace commits are unmerged", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    fixture.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: ODD_PATH, aliases: [] },
      activeOdd: ODD_PATH,
    });
    await writeFileAt(workspace.path, "feature.txt", "work\n");
    const listedSha = await commitAll(workspace.path, "feature work");
    await writeFileAt(
      workspace.path,
      ODD_PATH,
      bulletOddMarkdown([`Route: inline. Commit: \`${listedSha}\``]),
    );
    await commitAll(workspace.path, "record ODD progress");
    await writeFileAt(workspace.path, "not-landed.txt", "not landed\n");
    await commitAll(workspace.path, "not landed work");

    // origin/main carries only the listed task SHA; local main is reset behind it and dirty.
    const base = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repo, ["merge", "--ff-only", listedSha]);
    const originMain = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
    await git(fixture.repo, ["update-ref", "refs/remotes/origin/main", originMain]);
    await git(fixture.repo, ["reset", "--hard", base]);
    await writeFileAt(fixture.repo, "primary-dirty.txt", "dirty\n");

    await startSessionWithoutDetachedCycle();
    const outcome = await runCycle();

    expect(outcome?.removed).toEqual([]);
    expect(existsSync(`${workspace.path}/not-landed.txt`)).toBe(true);
    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(base);
  });

  it("closes a merged workspace in another registered project without moving its primary checkout", async () => {
    const second = await secondRepo();
    try {
      const foreign = await completedWorkIn(second.repo, "second-workspace");
      const base = (await git(second.repo, ["rev-parse", "HEAD"])).trim();
      await git(second.repo, ["merge", "--no-ff", foreign.branch ?? "", "-m", "merge PR"]);
      const mergedMain = (await git(second.repo, ["rev-parse", "HEAD"])).trim();
      await git(second.repo, ["update-ref", "refs/remotes/origin/main", mergedMain]);
      await git(second.repo, [
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      ]);
      await git(second.repo, ["reset", "--hard", base]);

      await startSessionWithoutDetachedCycle();
      const outcome = await runCycle();

      expect(outcome?.removed).toEqual([foreign.displayName]);
      expect(existsSync(foreign.path)).toBe(false);
      expect(fixture.registry.workspaces.get(foreign.id)?.closed).toBe(true);
      // Project B's clean primary checkout is never fast-forwarded by project A's session.
      expect((await git(second.repo, ["rev-parse", "HEAD"])).trim()).toBe(base);
    } finally {
      await rm(second.root, { recursive: true, force: true });
    }
  });

  it("scans registered projects at startup even when the session cwd is outside Git", async () => {
    const workspace = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);

    const pi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir });
    const ctx = createFakeContext({ cwd: fixture.root, recordedCwd: fixture.root });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    // Non-blocking: session start resolved while the detached scan has not run yet.
    expect(installed.state()?.binding.kind).toBe("unavailable");
    expect(existsSync(workspace.path)).toBe(true);
    expect(ctx.notifications.some((notice) => notice.message.includes("cleaned"))).toBe(false);

    await runCycle();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
    const cleaned = ctx.notifications.filter((notice) => notice.message.includes("cleaned"));
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]?.message).toContain(workspace.displayName);
  });
});
