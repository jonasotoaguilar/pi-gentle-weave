import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { getPrimaryClaim } from "../../lib/registry/index.ts";
import { git } from "../core/git/helpers.ts";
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

function claimOf(session: Session) {
  const repositoryId = session.extension.state()?.repository?.id;
  if (repositoryId === undefined) throw new Error("session has no repository");
  return getPrimaryClaim(repositoryId, { dbPath: join(fixture.stateDir, "registry.db") });
}

describe("primary-checkout claim across two sessions (T2)", () => {
  it("claims on the first main write, worktree-only-blocks the other session, and lets the owner switch and write", async () => {
    const a = await startSession("session-a");
    const b = await startSession("session-b");

    // First write attempt on main by A: the existing refusal, and A now owns the claim.
    const first = await toolCall(a, "write", { path: "src/a.ts", content: "x" });
    expect(first?.block).toBe(true);
    expect(first?.reason).toContain("the primary checkout has 'main' checked out");
    expect(first?.reason).toContain("switch branches");
    expect(claimOf(a)?.sessionId).toBe("session-a");
    expect(claimOf(a)?.branch).toBe("main");

    // B writing on main gets only the worktree way out.
    const blockedB = await toolCall(b, "write", { path: "src/b.ts", content: "y" });
    expect(blockedB?.block).toBe(true);
    expect(blockedB?.reason).toContain("worktree");
    expect(blockedB?.reason).not.toContain("switch branches");

    // B may not move the primary checkout branch; A may.
    const blockedSwitch = await toolCall(b, "bash", { command: "git switch -c feat/b" });
    expect(blockedSwitch?.block).toBe(true);
    expect(blockedSwitch?.reason).not.toContain("switch branches");

    const ownerSwitch = await toolCall(a, "bash", { command: "git switch -c feat/claim" });
    expect(ownerSwitch).toBeUndefined();
    expect(claimOf(a)?.sessionId).toBe("session-a");

    // The allowed switch runs for real; A's next write updates the claimed branch.
    await git(fixture.repo, ["switch", "-c", "feat/claim"]);
    const ownerWrite = await toolCall(a, "write", { path: "src/a.ts", content: "z" });
    expect(ownerWrite).toBeUndefined();
    expect(claimOf(a)?.sessionId).toBe("session-a");
    expect(claimOf(a)?.branch).toBe("feat/claim");

    // Off the principal branch B would once have written freely; the claim still refuses it.
    const blockedAfterSwitch = await toolCall(b, "write", { path: "src/b.ts", content: "y" });
    expect(blockedAfterSwitch?.block).toBe(true);
    expect(blockedAfterSwitch?.reason).toContain("worktree");
    expect(blockedAfterSwitch?.reason).not.toContain("switch branches");
  });

  it("S1: `git checkout <ref> -- <path>` restores on main are principal-refused writes, never branch switches, and create no claim", async () => {
    const a = await startSession("session-a");

    for (const command of ["git checkout main -- README.md", "git checkout HEAD -- README.md"]) {
      const restore = await toolCall(a, "bash", { command });
      expect(restore?.block, command).toBe(true);
      expect(restore?.reason, command).toContain("the primary checkout has 'main' checked out");
      expect(claimOf(a), command).toBeNull();
    }
  });

  it("S1: tree-ish `git checkout <ref> <path>` without `--` on fresh main is a principal-refused restore and creates no claim", async () => {
    const a = await startSession("session-a");

    for (const command of [
      "git checkout main README.md",
      "git checkout HEAD README.md",
      "git checkout HEAD~1 README.md",
    ]) {
      const restore = await toolCall(a, "bash", { command });
      expect(restore?.block, command).toBe(true);
      expect(restore?.reason, command).toBe(
        "Blocked: the primary checkout has 'main' checked out. Write an ODD at odd/tasks/<feature>.md for a worktree, or switch branches (if no other session owns it).",
      );
      expect(claimOf(a), command).toBeNull();
    }
  });

  it("S1: after A claims on main, B's restore gets the exact worktree-only refusal", async () => {
    const a = await startSession("session-a");
    const b = await startSession("session-b");

    const first = await toolCall(a, "write", { path: "src/a.ts", content: "x" });
    expect(first?.block).toBe(true);
    expect(claimOf(a)?.sessionId).toBe("session-a");

    const restore = await toolCall(b, "bash", { command: "git checkout HEAD -- README.md" });
    expect(restore?.block).toBe(true);
    expect(restore?.reason).toBe(
      "Blocked: another Pi session owns the primary checkout. Write an ODD at odd/tasks/<feature>.md for a worktree.",
    );
    expect(restore?.reason).not.toContain("switch branches");
    expect(claimOf(a)?.sessionId).toBe("session-a");
  });

  it("S1: after A claims on main, its `git checkout <ref> -- <path>` restores stay principal-refused", async () => {
    const a = await startSession("session-a");

    const first = await toolCall(a, "write", { path: "src/a.ts", content: "x" });
    expect(first?.block).toBe(true);
    expect(claimOf(a)?.sessionId).toBe("session-a");
    expect(claimOf(a)?.branch).toBe("main");

    for (const command of [
      "git checkout main -- README.md",
      "git checkout HEAD -- README.md",
      "git checkout main README.md",
      "git checkout HEAD README.md",
      "git checkout HEAD~1 README.md",
    ]) {
      const restore = await toolCall(a, "bash", { command });
      expect(restore?.block, command).toBe(true);
      expect(restore?.reason, command).toBe(
        "Blocked: the primary checkout has 'main' checked out. Write an ODD at odd/tasks/<feature>.md for a worktree, or switch branches (if no other session owns it).",
      );
      expect(claimOf(a)?.sessionId, command).toBe("session-a");
    }
  });

  it("S5: a successful bash branch switch refreshes the owner's stored claim branch at tool_result time", async () => {
    const a = await startSession("session-a");

    const first = await toolCall(a, "write", { path: "src/a.ts", content: "x" });
    expect(first?.block).toBe(true);
    expect(claimOf(a)?.branch).toBe("main");

    const ownerSwitch = await toolCall(a, "bash", { command: "git switch -c feat/claim" });
    expect(ownerSwitch).toBeUndefined();
    expect(claimOf(a)?.branch).toBe("main");

    await git(fixture.repo, ["switch", "-c", "feat/claim"]);
    await a.pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: `${a.sessionId}-${a.calls}`,
        input: { command: "git switch -c feat/claim" },
        content: [],
        isError: false,
      },
      a.ctx,
    );

    // Refreshed by the switch result itself, before any further write.
    expect(claimOf(a)?.sessionId).toBe("session-a");
    expect(claimOf(a)?.branch).toBe("feat/claim");
  });

  it("creates no claim for read-only calls or writes outside the repository", async () => {
    const a = await startSession("session-a");

    expect(await toolCall(a, "read", { path: "README.md" })).toBeUndefined();
    expect(await toolCall(a, "bash", { command: "git status" })).toBeUndefined();
    expect(
      await toolCall(a, "write", { path: join(fixture.root, "notes.md"), content: "x" }),
    ).toBeUndefined();
    expect(
      await toolCall(a, "bash", { command: `echo x > ${join(fixture.root, "notes.md")}` }),
    ).toBeUndefined();

    expect(claimOf(a)).toBeNull();
  });

  it("S1 regression: non-owner restore forms get worktree-only while owner keeps principal refusal", async () => {
    const a = await startSession("session-a");
    const b = await startSession("session-b");
    expect((await toolCall(a, "write", { path: "src/a.ts", content: "x" }))?.block).toBe(true);
    const principal =
      "Blocked: the primary checkout has 'main' checked out. Write an ODD at odd/tasks/<feature>.md for a worktree, or switch branches (if no other session owns it).";
    const worktreeOnly =
      "Blocked: another Pi session owns the primary checkout. Write an ODD at odd/tasks/<feature>.md for a worktree.";
    for (const command of [
      "git checkout main README.md",
      "git checkout HEAD README.md",
      "git checkout HEAD~1 README.md",
      "git checkout HEAD -- README.md",
    ]) {
      expect(await toolCall(a, "bash", { command }), command).toEqual({
        block: true,
        reason: principal,
      });
      expect(await toolCall(b, "bash", { command }), command).toEqual({
        block: true,
        reason: worktreeOnly,
      });
      expect(claimOf(a)?.sessionId, command).toBe("session-a");
    }
  });
});
