import { existsSync } from "node:fs";
import { rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createChildWorkspace, createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { maybeRunMergeCycle, releaseMergeCycle } from "../../lib/merge-cycle.ts";
import { workspaceTags } from "../../lib/odd/index.ts";
import { acquireLease, processStartMarker, releaseLease } from "../../lib/registry/index.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { commitAll, git, makeRepo, readText, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle, testConfig } from "../core/lifecycle/helpers.ts";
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

/** Poll on a short real delay until `predicate` holds or the deadline passes. */
async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Advance the fabricated origin principal by one commit adding `incomingPath`, then put local
 * main back at the base and point origin/main (and origin/HEAD) at the advanced commit.
 */
async function originMainAhead(
  incomingPath = "incoming.txt",
): Promise<{ base: string; advanced: string }> {
  const base = (await git(fixture.repo, ["rev-parse", "HEAD"])).trim();
  await writeFileAt(fixture.repo, incomingPath, "incoming work\n");
  const advanced = await commitAll(fixture.repo, "incoming work");
  await git(fixture.repo, ["reset", "--hard", base]);
  await git(fixture.repo, ["update-ref", "refs/remotes/origin/main", advanced]);
  await git(fixture.repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  return { base, advanced };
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

  it("never retires an ODD-associated worktree born from its base with no work of its own", async () => {
    // The born-from-the-base skip applies to ODD-associated workspaces; a root with no ODD
    // association retires on clean + merged proof even at its recorded base (see F5).
    const workspace = await createRootWorkspace(fixture.context());
    await associateOdd(workspace, ["done", "done"]);
    const head = (await git(workspace.path, ["rev-parse", "HEAD"])).trim();
    fixture.registry.workspaces.markCreated(workspace.id, { baseRevision: head });
    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("auto-closes a merged adopted root with no ODD association, but keeps a pending ODD open", async () => {
    const noOdd = await createRootWorkspace(fixture.context());
    await workOn(noOdd.path);
    await git(fixture.repo, ["merge", "--ff-only", noOdd.branch ?? ""]);

    const pending = await createRootWorkspace(fixture.context());
    await associateOdd(pending, ["done", "todo"]);
    await workOn(pending.path);
    await git(fixture.repo, ["merge", "--ff-only", pending.branch ?? ""]);

    await startSession();
    await runCycle();

    expect(existsSync(noOdd.path)).toBe(false);
    expect(existsSync(pending.path)).toBe(true);
    expect(fixture.registry.workspaces.get(noOdd.id)?.closed).toBe(true);
    expect(fixture.registry.workspaces.get(pending.id)?.closed).toBe(false);
  });

  it("keeps a merged adopted root open when its branch is not merged", async () => {
    const noOdd = await createRootWorkspace(fixture.context());
    await workOn(noOdd.path);

    await startSession();
    await runCycle();

    expect(existsSync(noOdd.path)).toBe(true);
    expect(fixture.registry.workspaces.get(noOdd.id)?.closed).toBe(false);
  });

  it("retires a finished merged root whose only ignored paths are provisioned artifacts", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "node_modules\n.env\nlocals/\n");
    await writeFileAt(fixture.repo, "package.json", JSON.stringify({ name: "fixture" }));
    await writeFileAt(fixture.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(fixture.repo, "ignore rules and manifests");
    await writeFileAt(fixture.repo, ".env", "DUMMY=primary\n");
    await writeFileAt(fixture.repo, "node_modules/dummy-dep/index.js", "module.exports = 1;\n");

    const provisionedOnly = await createRootWorkspace(fixture.context());
    await associateOdd(provisionedOnly, ["done", "done"]);
    await workOn(provisionedOnly.path);
    await git(fixture.repo, ["merge", "--ff-only", provisionedOnly.branch ?? ""]);

    const userContent = await createRootWorkspace(fixture.context());
    await associateOdd(userContent, ["done", "done"]);
    await workOn(userContent.path, "feature-user.txt");
    await git(fixture.repo, ["merge", "--ff-only", userContent.branch ?? ""]);
    await writeFileAt(userContent.path, "locals/notes.txt", "user notes\n");

    await startSession();
    await runCycle();

    expect(existsSync(provisionedOnly.path)).toBe(false);
    expect(fixture.registry.workspaces.get(provisionedOnly.id)?.closed).toBe(true);
    expect(existsSync(userContent.path)).toBe(true);
    expect(fixture.registry.workspaces.get(userContent.id)?.closed).toBe(false);
  });

  it("retires a finished merged root whose directory is already absent, but keeps an absent pending root", async () => {
    // Start the session (and let its detached cycle pass) before removing the directories:
    // the absent-directory path is about a directory that vanished after registration.
    await startSession();
    await new Promise<void>((resolve) => setImmediate(resolve));

    const absent = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", absent.branch ?? ""]);
    await rm(absent.path, { recursive: true, force: true });

    const absentPending = await createRootWorkspace(fixture.context());
    // A distinct ODD path: both workspaces share the primary's `odd/tasks` through the
    // shared symlink, so the pending document must not overwrite the finished one's.
    const pendingOddPath = "odd/tasks/pending-feature.md";
    fixture.registry.workspaces.setOdd(absentPending.id, {
      primaryOdd: { path: pendingOddPath, aliases: [] },
      activeOdd: pendingOddPath,
    });
    await writeFileAt(absentPending.path, pendingOddPath, oddMarkdown(["done", "todo"]));
    await commitAll(absentPending.path, "record pending ODD progress");
    await workOn(absentPending.path, "feature-pending.txt");
    await git(fixture.repo, ["merge", "--ff-only", absentPending.branch ?? ""]);
    await rm(absentPending.path, { recursive: true, force: true });

    const outcome = await runCycle();

    expect(outcome?.removed).toContain(absent.displayName);
    expect(fixture.registry.workspaces.get(absent.id)?.lifecycle).toBe("archived");
    expect(fixture.registry.workspaces.get(absent.id)?.closed).toBe(true);
    expect(fixture.registry.workspaces.get(absentPending.id)?.lifecycle).toBe("active");
    expect(fixture.registry.workspaces.get(absentPending.id)?.closed).toBe(false);
  });

  it("F5: retires a clean adopted root (no ODD) whose head equals its recorded base and is merged", async () => {
    const adopted = await createRootWorkspace(fixture.context());
    await workOn(adopted.path);
    await git(fixture.repo, ["merge", "--ff-only", adopted.branch ?? ""]);
    const head = (await git(adopted.path, ["rev-parse", "HEAD"])).trim();
    // Adoption records the current HEAD as the base: work landed before adoption.
    fixture.registry.workspaces.markCreated(adopted.id, { baseRevision: head });

    await startSession();
    await runCycle();

    expect(existsSync(adopted.path)).toBe(false);
    expect(fixture.registry.workspaces.get(adopted.id)?.closed).toBe(true);
  });

  it("F6: a missing worktree ODD blocks even when a finished copy exists in the primary checkout", async () => {
    // Versioned odd layout so the workspace carries a real odd/tasks dir of its own.
    await writeFileAt(fixture.repo, "odd/tasks/other.md", "# Other\n");
    await commitAll(fixture.repo, "versioned odd");
    const workspace = await createRootWorkspace(fixture.context());
    fixture.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: ODD_PATH, aliases: [] },
      activeOdd: ODD_PATH,
    });
    await workOn(workspace.path);
    // The associated ODD never lands in the worktree; a finished copy appears only in primary.
    await writeFileAt(fixture.repo, ODD_PATH, oddMarkdown(["done", "done"]));
    await commitAll(fixture.repo, "finished ODD in primary");
    await git(fixture.repo, ["merge", "--no-ff", workspace.branch ?? "", "-m", "merge PR"]);

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("F7: retires a missing-lifecycle root merged by branch proof, but not one whose branch is gone", async () => {
    const missingMerged = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", missingMerged.branch ?? ""]);
    await rm(missingMerged.path, { recursive: true, force: true });
    fixture.registry.workspaces.setLifecycle(missingMerged.id, "missing");

    const missingGone = await completedWorkIn(fixture.repo, "missing-gone", "gone.txt");
    await git(fixture.repo, ["merge", "--ff-only", missingGone.branch ?? ""]);
    await rm(missingGone.path, { recursive: true, force: true });
    fixture.registry.workspaces.setLifecycle(missingGone.id, "missing");
    await git(fixture.repo, ["worktree", "prune"]);
    await git(fixture.repo, ["branch", "-D", missingGone.branch ?? ""]);

    await startSession();
    const outcome = await runCycle();

    expect(outcome?.removed).toContain(missingMerged.displayName);
    expect(fixture.registry.workspaces.get(missingMerged.id)?.closed).toBe(true);
    expect(fixture.registry.workspaces.get(missingGone.id)?.closed).toBe(false);
  });

  it("F8: a same-name tag proves nothing for an absent worktree whose branch was deleted", async () => {
    await startSession();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const workspace = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await rm(workspace.path, { recursive: true, force: true });
    await git(fixture.repo, ["worktree", "prune"]);
    await git(fixture.repo, ["branch", "-D", workspace.branch ?? ""]);
    await git(fixture.repo, ["tag", workspace.branch ?? "", "HEAD"]);

    const outcome = await runCycle();

    expect(outcome?.removed ?? []).not.toContain(workspace.displayName);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("F1: keeps a finished merged root open when its allowlisted copy was edited after provisioning, file still present", async () => {
    await writeFileAt(fixture.repo, ".gitignore", ".env\n");
    await commitAll(fixture.repo, "ignore env");
    await writeFileAt(fixture.repo, ".env", "DUMMY=primary\n");

    const workspace = await createRootWorkspace(fixture.context());
    // Provisioning copied the primary's .env bytes into the worktree.
    expect(await readText(workspace.path, ".env")).toBe("DUMMY=primary\n");
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    // Same length, different bytes: user content now.
    await writeFileAt(workspace.path, ".env", "DUMMY=edited!\n");

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(existsSync(`${workspace.path}/.env`)).toBe(true);
    expect(await readText(workspace.path, ".env")).toBe("DUMMY=edited!\n");
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("F4: retires an absent missing adopted root whose branch tip equals its base, but keeps an absent ODD-associated born-from-base root", async () => {
    await startSession();
    await new Promise<void>((resolve) => setImmediate(resolve));

    const adopted = await createRootWorkspace(fixture.context({ name: "adopted-absent" }));
    await workOn(adopted.path);
    await git(fixture.repo, ["merge", "--ff-only", adopted.branch ?? ""]);
    const adoptedTip = (
      await git(fixture.repo, ["rev-parse", `refs/heads/${adopted.branch ?? ""}`])
    ).trim();
    fixture.registry.workspaces.markCreated(adopted.id, { baseRevision: adoptedTip });
    await rm(adopted.path, { recursive: true, force: true });
    fixture.registry.workspaces.setLifecycle(adopted.id, "missing");

    const oddBorn = await createRootWorkspace(fixture.context({ name: "odd-born-absent" }));
    await associateOdd(oddBorn, ["done", "done"]);
    const oddHead = (await git(oddBorn.path, ["rev-parse", "HEAD"])).trim();
    fixture.registry.workspaces.markCreated(oddBorn.id, { baseRevision: oddHead });
    await git(fixture.repo, ["merge", "--ff-only", oddBorn.branch ?? ""]);
    await rm(oddBorn.path, { recursive: true, force: true });
    fixture.registry.workspaces.setLifecycle(oddBorn.id, "missing");

    const outcome = await runCycle();

    expect(outcome?.removed).toContain(adopted.displayName);
    expect(fixture.registry.workspaces.get(adopted.id)?.closed).toBe(true);
    expect(fixture.registry.workspaces.get(adopted.id)?.lifecycle).toBe("archived");
    expect(outcome?.removed ?? []).not.toContain(oddBorn.displayName);
    expect(fixture.registry.workspaces.get(oddBorn.id)?.closed).toBe(false);
  });

  it("F5: a same-name tag's finished ODD does not override the real branch's pending ODD for an absent worktree", async () => {
    await startSession();
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Versioned odd layout so the workspace carries its own real odd/tasks dir whose
    // contents actually land on the branch (in shared mode writes leak to the primary).
    await writeFileAt(fixture.repo, "odd/tasks/other.md", "# Other\n");
    await commitAll(fixture.repo, "versioned odd");
    const workspace = await createRootWorkspace(fixture.context());
    fixture.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: ODD_PATH, aliases: [] },
      activeOdd: ODD_PATH,
    });
    await writeFileAt(workspace.path, ODD_PATH, oddMarkdown(["done", "todo"]));
    await commitAll(workspace.path, "record pending ODD");
    await workOn(workspace.path);
    const pendingTip = (await git(workspace.path, ["rev-parse", "HEAD"])).trim();
    // A finished-ODD commit reachable only through a tag sharing the branch's name.
    await writeFileAt(workspace.path, ODD_PATH, oddMarkdown(["done", "done"]));
    const finishedSha = await commitAll(workspace.path, "finished ODD only on tag");
    await git(workspace.path, ["tag", workspace.branch ?? "", finishedSha]);
    await git(workspace.path, ["reset", "--hard", pendingTip]);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await rm(workspace.path, { recursive: true, force: true });

    const outcome = await runCycle();

    expect(outcome?.removed ?? []).not.toContain(workspace.displayName);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("edited marker: keeps a finished merged root open when its platform marker was replaced by notes", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "node_modules\n");
    await writeFileAt(fixture.repo, "package.json", JSON.stringify({ name: "fixture" }));
    await writeFileAt(fixture.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(fixture.repo, "ignore node_modules and manifests");
    await writeFileAt(fixture.repo, "node_modules/dummy-dep/index.js", "module.exports = 1;\n");

    const workspace = await createRootWorkspace(fixture.context());
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await writeFileAt(workspace.path, "node_modules/.pi-workspaces-platform.json", "my notes\n");

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(await readText(workspace.path, "node_modules/.pi-workspaces-platform.json")).toBe(
      "my notes\n",
    );
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("legacy dependency link: without a manifest a vendor root symlink to a user toolchain stays open", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "vendor\n");
    await commitAll(fixture.repo, "ignore vendor");
    await writeFileAt(fixture.repo, "vendor/lib/code.go", "package lib\n");
    await writeFileAt(fixture.root, "toolchain/lib/code.go", "package lib\n");

    const workspace = await createRootWorkspace(fixture.context());
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    // Simulate a pre-manifest worktree, then replace the real vendor dir with a root symlink.
    if (workspace.gitAdminDir === null) throw new Error("no admin dir");
    await rm(join(workspace.gitAdminDir, "pi-workspaces", "provision-manifest.json"));
    await rm(join(workspace.path, "vendor"), { recursive: true, force: true });
    await symlink(join(fixture.root, "toolchain"), join(workspace.path, "vendor"), "dir");

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("replacement copy link: an allowlisted copy replaced by a symlink to identical bytes stays open", async () => {
    await writeFileAt(fixture.repo, ".gitignore", ".env\n");
    await commitAll(fixture.repo, "ignore env");
    await writeFileAt(fixture.repo, ".env", "DUMMY=primary\n");
    await writeFileAt(fixture.repo, "elsewhere.env-target", "DUMMY=primary\n");

    const workspace = await createRootWorkspace(fixture.context());
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await rm(join(workspace.path, ".env"));
    await symlink(join(fixture.repo, "elsewhere.env-target"), join(workspace.path, ".env"));

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("legacy excluded subtree: identical locals/node_modules content under an allowlist stays open without a manifest", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "locals/\n");
    await commitAll(fixture.repo, "ignore locals");
    await writeFileAt(fixture.repo, "locals/node_modules/user-notes.txt", "user notes\n");

    const workspace = await createRootWorkspace(
      fixture.context({
        config: testConfig({ provisioning: { allowlist: ["locals/**"] } }),
      }),
    );
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    if (workspace.gitAdminDir === null) throw new Error("no admin dir");
    await rm(join(workspace.gitAdminDir, "pi-workspaces", "provision-manifest.json"));
    await writeFileAt(workspace.path, "locals/node_modules/user-notes.txt", "user notes\n");

    // The session config carries the same allowlist, so the fallback in the cycle sees it.
    const pi = createFakePi({
      settings: { piWorkspaces: { provisioning: { allowlist: ["locals/**"] } } },
    });
    installed = install(pi, { stateDir: fixture.stateDir });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("private dangling link: a dangling symlink copied by private provisioning still retires", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "node_modules\n");
    await commitAll(fixture.repo, "ignore node_modules");
    await writeFileAt(fixture.repo, "node_modules/dep/x.js", "x\n");
    await symlink("missing-target", join(fixture.repo, "node_modules", "dangling"));

    const workspace = await createRootWorkspace(
      fixture.context({
        config: testConfig({ provisioning: { nodeModules: "private" } }),
      }),
    );
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
  });

  it("absent root whose versioned ODD symlink leads to pending tasks stays open", async () => {
    await startSession();
    await new Promise<void>((resolve) => setImmediate(resolve));

    await writeFileAt(fixture.repo, "odd/tasks/other.md", "# Other\n");
    await commitAll(fixture.repo, "versioned odd");
    const workspace = await createRootWorkspace(fixture.context());
    const linkedOddPath = "odd/tasks/linked.md";
    fixture.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: linkedOddPath, aliases: [] },
      activeOdd: linkedOddPath,
    });
    await writeFileAt(workspace.path, "odd/tasks/pending.md", oddMarkdown(["done", "todo"]));
    await symlink("pending.md", join(workspace.path, "odd/tasks/linked.md"));
    await commitAll(workspace.path, "record pending ODD behind a link");
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await rm(workspace.path, { recursive: true, force: true });

    const outcome = await runCycle();

    expect(outcome?.removed ?? []).not.toContain(workspace.displayName);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("legacy marker with user field: keeps a finished merged root open when its legacy platform marker carries an extra field", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "node_modules\n");
    await writeFileAt(fixture.repo, "package.json", JSON.stringify({ name: "fixture" }));
    await writeFileAt(fixture.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(fixture.repo, "ignore node_modules and manifests");
    await writeFileAt(fixture.repo, "node_modules/dummy-dep/index.js", "module.exports = 1;\n");

    const workspace = await createRootWorkspace(fixture.context());
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    if (workspace.gitAdminDir === null) throw new Error("no admin dir");
    await rm(join(workspace.gitAdminDir, "pi-workspaces", "provision-manifest.json"));
    const markerRel = "node_modules/.pi-workspaces-platform.json";
    const marker = JSON.parse(await readText(workspace.path, markerRel)) as Record<string, unknown>;
    const marked = `${JSON.stringify({ ...marker, note: "user field" }, null, 2)}\n`;
    await writeFileAt(workspace.path, markerRel, marked);

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(await readText(workspace.path, markerRel)).toBe(marked);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("legacy allowlist source directory symlink: keeps a finished merged root open", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "locals/\n");
    await commitAll(fixture.repo, "ignore locals");
    await writeFileAt(fixture.repo, "locals-real/notes.txt", "real notes\n");
    await commitAll(fixture.repo, "real locals");

    const workspace = await createRootWorkspace(
      fixture.context({
        config: testConfig({ provisioning: { allowlist: ["locals/**/*.txt"] } }),
      }),
    );
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    if (workspace.gitAdminDir === null) throw new Error("no admin dir");
    await rm(join(workspace.gitAdminDir, "pi-workspaces", "provision-manifest.json"));
    await symlink(join(fixture.repo, "locals-real"), join(workspace.path, "locals"), "dir");

    const pi = createFakePi({
      settings: { piWorkspaces: { provisioning: { allowlist: ["locals/**/*.txt"] } } },
    });
    installed = install(pi, { stateDir: fixture.stateDir });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("stable stock private copy: retires a finished merged root with an untouched private copy", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "node_modules\n");
    await commitAll(fixture.repo, "ignore node_modules");
    await writeFileAt(fixture.repo, "node_modules/dep/index.js", "v1\n");

    const workspace = await createRootWorkspace(
      fixture.context({ config: testConfig({ provisioning: { nodeModules: "private" } }) }),
    );
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
  });

  it("stock private copy after source update: still retires when the primary source changed after provisioning", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "node_modules\n");
    await commitAll(fixture.repo, "ignore node_modules");
    await writeFileAt(fixture.repo, "node_modules/dep/index.js", "v1\n");

    const workspace = await createRootWorkspace(
      fixture.context({ config: testConfig({ provisioning: { nodeModules: "private" } }) }),
    );
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await writeFileAt(fixture.repo, "node_modules/dep/index.js", "v2\n");

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
  });

  it("private copy edited to match updated source: stays open with bytes intact", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "node_modules\n");
    await commitAll(fixture.repo, "ignore node_modules");
    await writeFileAt(fixture.repo, "node_modules/dep/index.js", "v1\n");

    const workspace = await createRootWorkspace(
      fixture.context({ config: testConfig({ provisioning: { nodeModules: "private" } }) }),
    );
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await writeFileAt(fixture.repo, "node_modules/dep/index.js", "v2\n");
    await writeFileAt(workspace.path, "node_modules/dep/index.js", "v2\n");

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(await readText(workspace.path, "node_modules/dep/index.js")).toBe("v2\n");
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("dangling branch ODD with finished primary fallback: keeps an absent root open", async () => {
    await startSession();
    await new Promise<void>((resolve) => setImmediate(resolve));

    await writeFileAt(fixture.repo, "odd/tasks/other.md", "# Other\n");
    await commitAll(fixture.repo, "versioned odd");
    const workspace = await createRootWorkspace(fixture.context());
    const linkedOddPath = "odd/tasks/linked.md";
    fixture.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: linkedOddPath, aliases: [] },
      activeOdd: linkedOddPath,
    });
    await symlink("missing-target.md", join(workspace.path, "odd/tasks/linked.md"));
    await commitAll(workspace.path, "record dangling ODD link");
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    // The primary now carries a finished document at the same path; the branch still dangles.
    await rm(join(fixture.repo, linkedOddPath));
    await writeFileAt(fixture.repo, linkedOddPath, oddMarkdown(["done", "done"]));
    await commitAll(fixture.repo, "finished ODD in primary");
    await rm(workspace.path, { recursive: true, force: true });

    const outcome = await runCycle();

    expect(outcome?.removed ?? []).not.toContain(workspace.displayName);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
  });

  it("unmerged work after an otherwise eligible merge: keeps the root open", async () => {
    const workspace = await completedWork();
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    await workOn(workspace.path, "later.txt");

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("keeps a provisioned-only merged root open while a candidate integration is pending", async () => {
    await writeFileAt(fixture.repo, ".gitignore", "node_modules\n");
    await commitAll(fixture.repo, "ignore node_modules");
    await writeFileAt(fixture.repo, "node_modules/dummy-dep/index.js", "module.exports = 1;\n");

    const workspace = await createRootWorkspace(fixture.context());
    await associateOdd(workspace, ["done", "done"]);
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    fixture.registry.integrations.create({ workspaceId: workspace.id, status: "pending" });

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(true);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(false);
  });

  it("auto-closes a merged worktree whose readable ODD has zero tasks (0/0 finished)", async () => {
    const workspace = await createRootWorkspace(fixture.context());
    fixture.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: ODD_PATH, aliases: [] },
      activeOdd: ODD_PATH,
    });
    await writeFileAt(
      workspace.path,
      ODD_PATH,
      "# Feature\n\n## Specs\n\n- S1: something\n\n## Log\n\n- L1: started\n",
    );
    await commitAll(workspace.path, "record zero-task ODD");
    await workOn(workspace.path);
    await git(fixture.repo, ["merge", "--ff-only", workspace.branch ?? ""]);
    const record = fixture.registry.workspaces.get(workspace.id) ?? workspace;
    expect((await workspaceTags(record)).finished).toBe(true);

    await startSession();
    await runCycle();

    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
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

  it("forces an immediate cycle for merge-like commands in wrapped codemode inputs, but not for unrelated tools", async () => {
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
    calls.length = 0;

    const result = (toolName: string, toolCallId: string, input: unknown) =>
      pi.fire(
        "tool_result",
        {
          type: "tool_result",
          toolName,
          toolCallId,
          input,
          content: [{ type: "text", text: "done" }],
          isError: false,
        },
        ctx,
      );

    // Unrelated wrapped and file-tool inputs never force a cycle.
    await result("codemode", "code-status", {
      code: "await tools.bash({command: 'git status --short'})",
    });
    expect(calls).toHaveLength(0);
    await result("read", "read-merge-guide", { path: "docs/merge-guide.md" });
    expect(calls).toHaveLength(0);

    // A merge run through a wrapped codemode bash invocation forces immediately.
    await result("codemode", "code-stack-merge", {
      code: "await tools.bash({command: 'gh stack merge --squash'})",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ force: true, fetch: true });
    calls.length = 0;

    // A nested structured bash invocation under another wrapper also forces.
    await result("codemode", "code-nested-pull", {
      tools: [{ name: "bash", arguments: { command: "git pull --ff-only" } }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ force: true, fetch: true });
    calls.length = 0;

    await result("codemode", "code-git-merge", {
      code: 'await tools.bash({command: "git merge origin/main"})',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ force: true, fetch: true });
    calls.length = 0;

    // Native bash still forces, as before.
    await result("bash", "bash-rebase", { command: "git rebase origin/main" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ force: true, fetch: true });
  });

  it("runs the periodic auto-refresh non-forced with fetch while the session is active", async () => {
    const calls: Array<{ state: unknown; force?: boolean; fetch?: boolean }> = [];
    const pi = createFakePi({ settings: {} });
    installed = install(pi, {
      stateDir: fixture.stateDir,
      mergeCycleAutoRefreshIntervalMs: 10,
      mergeCycle: async (input) => {
        calls.push(input);
        return { fetched: false, fastForwarded: false, removed: [] };
      },
    });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls[0]).toMatchObject({ force: true, fetch: true });
    calls.length = 0;

    expect(await waitUntil(() => calls.length > 0)).toBe(true);
    expect(calls[0]).toMatchObject({ force: false, fetch: true });
    expect(calls[0]?.state).toBe(installed.state());
  });

  it("gives a session outside Git the periodic timer so registered projects still refresh", async () => {
    const calls: Array<{ state: { repository: unknown }; force?: boolean; fetch?: boolean }> = [];
    const pi = createFakePi({ settings: {} });
    installed = install(pi, {
      stateDir: fixture.stateDir,
      mergeCycleAutoRefreshIntervalMs: 10,
      mergeCycle: async (input) => {
        calls.push(input as { state: { repository: unknown } });
        return { fetched: false, fastForwarded: false, removed: [] };
      },
    });
    const ctx = createFakeContext({ cwd: fixture.root, recordedCwd: fixture.root });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(installed.state()?.repository).toBeNull();
    calls.length = 0;

    expect(await waitUntil(() => calls.length > 0)).toBe(true);
    expect(calls[0]).toMatchObject({ force: false, fetch: true });
    expect(calls[0]?.state.repository).toBeNull();
  });

  it("stops the periodic timer on session shutdown and on closeState", async () => {
    const calls: unknown[] = [];
    const pi = createFakePi({ settings: {} });
    installed = install(pi, {
      stateDir: fixture.stateDir,
      mergeCycleAutoRefreshIntervalMs: 10,
      mergeCycle: async () => {
        calls.push({});
        return { fetched: false, fastForwarded: false, removed: [] };
      },
    });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    calls.length = 0;
    expect(await waitUntil(() => calls.length > 0)).toBe(true);

    await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
    expect(installed.state()).toBeNull();
    const afterShutdown = calls.length;
    await delay(60);
    expect(calls).toHaveLength(afterShutdown);

    // Restart and close through the installed extension's close(), which runs closeState.
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    calls.length = 0;
    expect(await waitUntil(() => calls.length > 0)).toBe(true);
    await installed.close();
    const afterClose = calls.length;
    await delay(60);
    expect(calls).toHaveLength(afterClose);
  });

  it("does not fire the previous state's timer after the session state is replaced", async () => {
    const calls: Array<{ state: unknown; force?: boolean }> = [];
    const pi = createFakePi({ settings: {} });
    installed = install(pi, {
      stateDir: fixture.stateDir,
      mergeCycleAutoRefreshIntervalMs: 10,
      mergeCycle: async (input) => {
        calls.push(input);
        return { fetched: false, fastForwarded: false, removed: [] };
      },
    });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const firstState = installed.state();
    expect(firstState).not.toBeNull();
    expect(await waitUntil(() => calls.some((call) => call.force === false))).toBe(true);

    await pi.fire("session_start", { type: "session_start", reason: "reload" }, ctx);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const secondState = installed.state();
    expect(secondState).not.toBeNull();
    expect(secondState).not.toBe(firstState);
    expect(
      await waitUntil(() =>
        calls.some((call) => call.state === secondState && call.force === false),
      ),
    ).toBe(true);

    const firstCount = calls.filter((call) => call.state === firstState).length;
    const secondCount = calls.filter((call) => call.state === secondState).length;
    await delay(60);
    expect(calls.filter((call) => call.state === firstState)).toHaveLength(firstCount);
    expect(calls.filter((call) => call.state === secondState).length).toBeGreaterThan(secondCount);
  });

  it("fast-forwards a primary with a non-colliding untracked file and keeps the file", async () => {
    const { base, advanced } = await originMainAhead();
    await writeFileAt(fixture.repo, "scratch.txt", "keep me\n");
    await startSessionWithoutDetachedCycle();

    const outcome = await runCycle();

    expect(outcome?.fastForwarded).toBe(true);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(advanced);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).not.toBe(base);
    expect(await readText(fixture.repo, "scratch.txt")).toBe("keep me\n");
    expect(await readText(fixture.repo, "incoming.txt")).toBe("incoming work\n");
  });

  it("leaves a primary untouched when an untracked file would be overwritten by the fast-forward", async () => {
    const { base } = await originMainAhead();
    await writeFileAt(fixture.repo, "incoming.txt", "user untracked\n");
    await startSessionWithoutDetachedCycle();

    const outcome = await runCycle();

    expect(outcome?.fastForwarded).toBe(false);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(base);
    expect(await readText(fixture.repo, "incoming.txt")).toBe("user untracked\n");
  });

  it("still refuses to fast-forward a primary with a tracked dirty file", async () => {
    await writeFileAt(fixture.repo, "tracked.txt", "tracked base\n");
    await commitAll(fixture.repo, "track a file");
    const { base } = await originMainAhead();
    await writeFileAt(fixture.repo, "tracked.txt", "dirty tracked\n");
    await startSessionWithoutDetachedCycle();

    const outcome = await runCycle();

    expect(outcome?.fastForwarded).toBe(false);
    expect((await git(fixture.repo, ["rev-parse", "HEAD"])).trim()).toBe(base);
    expect(await readText(fixture.repo, "tracked.txt")).toBe("dirty tracked\n");
    expect(existsSync(`${fixture.repo}/incoming.txt`)).toBe(false);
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
