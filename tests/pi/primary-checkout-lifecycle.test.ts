import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { readHeadBranch } from "../../lib/git/branch-state.ts";
import { resolveRepository } from "../../lib/git/index.ts";
import { reconcileStalePrimaryClaim, releasePrimaryCheckout } from "../../lib/primary-checkout.ts";
import {
  acquirePrimaryClaim,
  getPrimaryClaim,
  processStartMarker,
} from "../../lib/registry/index.ts";
import { commitAll, git, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { createFakeContext, createFakePi, type FakeContext, type FakePi } from "./fake.ts";

let fixture: LifecycleFixture;
let installations: InstalledExtension[] = [];

beforeEach(async () => {
  fixture = await setupLifecycle();
  installations = [];
});

afterEach(async () => {
  for (const extension of installations) await extension.close();
  installations = [];
  await fixture.cleanup();
});

interface Session {
  extension: InstalledExtension;
  pi: FakePi;
  ctx: FakeContext;
  sessionId: string;
  calls: number;
}

async function startSession(sessionId: string): Promise<Session> {
  const pi = createFakePi();
  const extension = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
  installations.push(extension);
  const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo, sessionId });
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
  expect(extension.state()?.binding.kind).toBe("primary");
  return { extension, pi, ctx, sessionId, calls: 0 };
}

async function toolCall(
  session: Session,
  toolName: string,
  input: Record<string, unknown>,
): Promise<{ block?: boolean; reason?: string } | undefined> {
  session.calls += 1;
  const result = await session.pi.fire(
    "tool_call",
    { type: "tool_call", toolName, toolCallId: `${session.sessionId}-${session.calls}`, input },
    session.ctx,
  );
  return result as { block?: boolean; reason?: string } | undefined;
}

async function shutdown(session: Session): Promise<void> {
  await session.pi.fire(
    "session_shutdown",
    { type: "session_shutdown", reason: "shutdown" },
    session.ctx,
  );
}

function repositoryIdOf(session?: Session): string {
  const id = session?.extension.state()?.repository?.id;
  if (id === undefined) throw new Error("session has no repository");
  return id;
}

function claimFor(repositoryId: string) {
  return getPrimaryClaim(repositoryId, { dbPath: join(fixture.stateDir, "registry.db") });
}

function claimOf(session: Session) {
  return claimFor(repositoryIdOf(session));
}

/** A pid whose process has already exited, so the recorded owner is verified dead. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  if (child.pid === undefined) throw new Error("dead child has no pid");
  return child.pid;
}

/** `file.txt` differs between main and the feature branch, so a dirty edit blocks switching back. */
async function divergeMainAndFeature(dirty: boolean): Promise<void> {
  await writeFileAt(fixture.repo, "file.txt", "main\n");
  await commitAll(fixture.repo, "main file");
  await git(fixture.repo, ["switch", "-c", "feat/lifecycle"]);
  await writeFileAt(fixture.repo, "file.txt", "feat\n");
  await commitAll(fixture.repo, "feat file");
  if (dirty) await writeFile(join(fixture.repo, "file.txt"), "dirty\n");
}

/** The owner first claims on main (refused), then really switches the checkout to the feature branch. */
async function claimAndSwitch(session: Session): Promise<void> {
  const first = await toolCall(session, "write", { path: "src/x.ts", content: "x" });
  expect(first?.block).toBe(true);
  expect(claimOf(session)?.sessionId).toBe(session.sessionId);
}

async function switchToFeatureBranch(): Promise<void> {
  await git(fixture.repo, ["switch", "-c", "feat/lifecycle"]);
  expect(readHeadBranch(fixture.repo)).toBe("feat/lifecycle");
}

/** A second session start, resuming `sessionId` in a fresh install (same process). */
async function resumeSession(sessionId: string): Promise<Session> {
  return startSession(sessionId);
}

describe("primary checkout lifecycle (T3)", () => {
  it("owner session_shutdown switches the primary checkout back to main and deletes the claim", async () => {
    const a = await startSession("session-a");
    await claimAndSwitch(a);
    await switchToFeatureBranch();
    const repositoryId = repositoryIdOf(a);

    await shutdown(a);

    expect(readHeadBranch(fixture.repo)).toBe("main");
    expect(claimFor(repositoryId)).toBeNull();
    expect(a.ctx.notifications.some((notice) => notice.message.includes("stayed on"))).toBe(false);
  });

  it("S3: detached HEAD at shutdown is returned to the principal branch and the claim is released", async () => {
    const a = await startSession("session-a");
    await claimAndSwitch(a);
    await switchToFeatureBranch();
    await git(fixture.repo, ["switch", "--detach"]);
    expect(readHeadBranch(fixture.repo)).toBeNull();
    const repositoryId = repositoryIdOf(a);

    await shutdown(a);

    expect(readHeadBranch(fixture.repo)).toBe("main");
    expect(claimFor(repositoryId)).toBeNull();
    expect(a.ctx.notifications.some((notice) => notice.message.includes("stayed on"))).toBe(false);
  });

  it("dirty/conflicting tree: shutdown leaves the feature branch checked out, releases the claim, and notifies", async () => {
    const a = await startSession("session-a");
    await claimAndSwitch(a);
    await divergeMainAndFeature(true);
    // Claim ownership followed the real switch: refresh it through an owner write attempt is not
    // needed; the claim recorded at the first attempt is the owner's either way.
    expect(claimOf(a)?.sessionId).toBe("session-a");
    expect(readHeadBranch(fixture.repo)).toBe("feat/lifecycle");
    const repositoryId = repositoryIdOf(a);

    await shutdown(a);

    expect(readHeadBranch(fixture.repo)).toBe("feat/lifecycle");
    expect(claimFor(repositoryId)).toBeNull();
    const notice = a.ctx.notifications.find((entry) => entry.message.includes("stayed on"));
    expect(notice).toBeDefined();
    expect(notice?.kind).toBe("warning");
    expect(notice?.message).toContain("'feat/lifecycle'");
    expect(notice?.message).toContain("'main'");
    expect(notice?.message.toLowerCase()).toContain("stash");
  });

  it("leaving primary via the ODD route releases the claim and returns primary to main", async () => {
    const a = await startSession("session-a");
    await claimAndSwitch(a);
    await switchToFeatureBranch();

    const result = await toolCall(a, "write", {
      path: "odd/tasks/lifecycle-leave.md",
      content: "# Leave\n",
    });

    expect(result).toBeUndefined();
    expect(claimOf(a)).toBeNull();
    expect(readHeadBranch(fixture.repo)).toBe("main");
  });

  it("resume after the human manually switched primary to main releases the resumed session's stale claim", async () => {
    const a = await startSession("session-a");
    await claimAndSwitch(a);
    await switchToFeatureBranch();
    expect(claimOf(a)?.sessionId).toBe("session-a");

    // The human returns the checkout to main outside Pi, then the same session resumes.
    await git(fixture.repo, ["switch", "main"]);
    const resumed = await resumeSession("session-a");

    expect(claimFor(repositoryIdOf(resumed))).toBeNull();
    expect(readHeadBranch(fixture.repo)).toBe("main");
  });

  it("a dead owner's claim is released on session start and the leftover feature branch is switched back", async () => {
    const info = await resolveRepository(fixture.repo);
    const repository = fixture.registry.repositories.upsert({
      commonDir: info.commonDir,
      primaryPath: info.primaryPath,
    });
    await switchToFeatureBranch();
    const { acquired } = acquirePrimaryClaim(
      {
        repositoryId: repository.id,
        owner: { sessionId: "dead-session", pid: deadPid(), startMarker: "gone" },
        branch: "feat/lifecycle",
      },
      { dbPath: join(fixture.stateDir, "registry.db") },
    );
    expect(acquired).toBe(true);

    const b = await startSession("session-b");

    expect(claimFor(repositoryIdOf(b))).toBeNull();
    expect(readHeadBranch(fixture.repo)).toBe("main");
  });

  it("a live other owner's claim is untouched by another session's start and shutdown", async () => {
    const a = await startSession("session-a");
    await claimAndSwitch(a);
    await switchToFeatureBranch();

    const b = await startSession("session-b");
    expect(claimOf(b)?.sessionId).toBe("session-a");
    expect(readHeadBranch(fixture.repo)).toBe("feat/lifecycle");

    await shutdown(b);

    expect(claimOf(a)?.sessionId).toBe("session-a");
    expect(readHeadBranch(fixture.repo)).toBe("feat/lifecycle");
  });

  it("helper: releasePrimaryCheckout is a no-op for a non-owner and switches for the owner", async () => {
    const info = await resolveRepository(fixture.repo);
    const repository = fixture.registry.repositories.upsert({
      commonDir: info.commonDir,
      primaryPath: info.primaryPath,
    });
    const dbPath = join(fixture.stateDir, "registry.db");
    acquirePrimaryClaim(
      {
        repositoryId: repository.id,
        owner: {
          sessionId: "owner-session",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        branch: "main",
      },
      { dbPath },
    );
    await switchToFeatureBranch();

    const refused = await releasePrimaryCheckout({
      repositoryId: repository.id,
      primaryPath: fixture.repo,
      sessionId: "other-session",
      dbPath,
    });
    expect(refused.releasedClaim).toBe(false);
    expect(refused.switchedToPrincipal).toBe(false);
    expect(refused.notice).toBeNull();
    expect(getPrimaryClaim(repository.id, { dbPath })?.sessionId).toBe("owner-session");
    expect(readHeadBranch(fixture.repo)).toBe("feat/lifecycle");

    const released = await releasePrimaryCheckout({
      repositoryId: repository.id,
      primaryPath: fixture.repo,
      sessionId: "owner-session",
      dbPath,
    });
    expect(released.releasedClaim).toBe(true);
    expect(released.switchedToPrincipal).toBe(true);
    expect(released.branch).toBe("main");
    expect(released.principalBranch).toBe("main");
    expect(released.notice).toBeNull();
    expect(getPrimaryClaim(repository.id, { dbPath })).toBeNull();
    expect(readHeadBranch(fixture.repo)).toBe("main");
  });

  it("helper: reconcile releases a dead owner's claim and reports the dirty-tree notice", async () => {
    await divergeMainAndFeature(true);
    const info = await resolveRepository(fixture.repo);
    const repository = fixture.registry.repositories.upsert({
      commonDir: info.commonDir,
      primaryPath: info.primaryPath,
    });
    const dbPath = join(fixture.stateDir, "registry.db");
    acquirePrimaryClaim(
      {
        repositoryId: repository.id,
        owner: { sessionId: "dead-session", pid: deadPid(), startMarker: "gone" },
        branch: "feat/lifecycle",
      },
      { dbPath },
    );

    const outcome = await reconcileStalePrimaryClaim({
      repositoryId: repository.id,
      primaryPath: fixture.repo,
      sessionId: "resumed-session",
      dbPath,
    });

    expect(outcome.releasedClaim).toBe(true);
    expect(outcome.switchedToPrincipal).toBe(false);
    expect(outcome.branch).toBe("feat/lifecycle");
    expect(outcome.principalBranch).toBe("main");
    expect(outcome.notice).toContain("'feat/lifecycle'");
    expect(outcome.notice).toContain("'main'");
    expect(outcome.notice?.toLowerCase()).toContain("stash");
    expect(getPrimaryClaim(repository.id, { dbPath })).toBeNull();
    expect(readHeadBranch(fixture.repo)).toBe("feat/lifecycle");
  });

  it("helper: reconcile leaves a live other owner's claim and branch untouched", async () => {
    await switchToFeatureBranch();
    const info = await resolveRepository(fixture.repo);
    const repository = fixture.registry.repositories.upsert({
      commonDir: info.commonDir,
      primaryPath: info.primaryPath,
    });
    const dbPath = join(fixture.stateDir, "registry.db");
    acquirePrimaryClaim(
      {
        repositoryId: repository.id,
        owner: {
          sessionId: "live-owner",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        branch: "feat/lifecycle",
      },
      { dbPath },
    );

    const outcome = await reconcileStalePrimaryClaim({
      repositoryId: repository.id,
      primaryPath: fixture.repo,
      sessionId: "resumed-session",
      dbPath,
    });

    expect(outcome.releasedClaim).toBe(false);
    expect(outcome.switchedToPrincipal).toBe(false);
    expect(outcome.notice).toBeNull();
    expect(getPrimaryClaim(repository.id, { dbPath })?.sessionId).toBe("live-owner");
    expect(readHeadBranch(fixture.repo)).toBe("feat/lifecycle");
  });
});
