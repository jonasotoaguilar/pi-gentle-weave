import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { archiveWorkspace, removeWorkspace } from "../../../lib/lifecycle/index.ts";
import { acquireLease, getLease, processStartMarker } from "../../../lib/registry/index.ts";
import { restoreArchivedWorkspace } from "../../../lib/session/index.ts";
import { commitAll, git, writeFileAt } from "../git/helpers.ts";
import { type SessionFixture, setupSession } from "./helpers.ts";

let fixture: SessionFixture;

beforeEach(async () => {
  fixture = await setupSession();
});

afterEach(async () => {
  await fixture.cleanup();
});

function options(workspaceId: string) {
  return {
    workspaceId,
    repoPath: fixture.repo,
    registry: fixture.registry,
    config: fixture.config,
    lockDir: fixture.stateDir,
  };
}

async function archive(workspaceId: string): Promise<void> {
  await archiveWorkspace({
    workspaceId,
    registry: fixture.registry,
    config: fixture.config,
    lockDir: fixture.stateDir,
  });
}

async function remove(workspaceId: string, acknowledgeUniqueCommits = false): Promise<void> {
  await removeWorkspace({
    workspaceId,
    registry: fixture.registry,
    config: fixture.config,
    lockDir: fixture.stateDir,
    ...(acknowledgeUniqueCommits ? { acknowledgeUniqueCommits: true } : {}),
  });
}

describe("restoreArchivedWorkspace", () => {
  it("revives an archived workspace whose directory is intact without creating anything", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    fixture.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: "odd/tasks/auth.md", aliases: ["odd/tasks/old-auth.md"] },
      activeOdd: "odd/tasks/auth.md",
    });
    fixture.registry.sessions.upsert({
      id: "session-restore",
      repositoryId: fixture.repository.id,
      name: "Keep me",
      meaningful: true,
    });
    fixture.associate("session-restore", workspace.id, workspace.path);
    const revision = (await git(workspace.path, ["rev-parse", "HEAD"])).trim();

    await archive(workspace.id);

    const result = await restoreArchivedWorkspace(options(workspace.id));

    expect(result.restored).toBe(true);
    if (!result.restored) throw new Error("the restore was refused");
    expect(result.workspace.lifecycle).toBe("active");
    expect(result.workspace.path).toBe(workspace.path);
    expect(result.workspace.branch).toBe(workspace.branch);
    expect(result.workspace.previousPaths).toEqual(workspace.previousPaths);
    expect(result.workspace.primaryOdd).toEqual({
      path: "odd/tasks/auth.md",
      aliases: ["odd/tasks/old-auth.md"],
    });
    expect(result.workspace.activeOdd).toBe("odd/tasks/auth.md");
    expect(existsSync(workspace.path)).toBe(true);
    expect((await git(workspace.path, ["rev-parse", "HEAD"])).trim()).toBe(revision);

    // Archiving keeps the directory, so nothing is released: the tombstone, the conversation and
    // its association stay, and restoring brings the same workspace back.
    expect(fixture.registry.journal.list({ operation: "workspace_tombstone" })).toHaveLength(1);
    expect(fixture.registry.associations.listForWorkspace(workspace.id)).toHaveLength(1);
    expect(fixture.registry.sessions.get("session-restore")?.name).toBe("Keep me");
    expect(
      (await git(fixture.repo, ["worktree", "list", "--porcelain"])).match(/^worktree /gm),
    ).toHaveLength(2);

    const restores = fixture.registry.journal.list({ operation: "workspace_restore" });
    expect(restores).toHaveLength(1);
    expect(restores[0]?.state).toBe("completed");
  });

  it("records the restore in the opt-in debug log only when debug is enabled", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await archive(workspace.id);
    const logPath = join(fixture.stateDir, "debug.log");

    const quiet = await restoreArchivedWorkspace(options(workspace.id));
    expect(quiet.restored).toBe(true);
    expect(existsSync(logPath)).toBe(false);

    await archive(workspace.id);
    const loud = await restoreArchivedWorkspace({
      ...options(workspace.id),
      config: { ...fixture.config, debug: true },
    });
    expect(loud.restored).toBe(true);
    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("restore");
    expect(lines[0]).toContain(workspace.id);
    expect(lines[0]).not.toContain("message");
  });

  it("recreates a removed workspace from its recorded revision and preserved branch", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await writeFileAt(workspace.path, "note.md", "kept in the branch\n");
    const revision = await commitAll(workspace.path, "workspace work");
    fixture.associate("session-recreate", workspace.id, workspace.path);

    await remove(workspace.id, true);
    expect(existsSync(workspace.path)).toBe(false);

    expect(fixture.registry.workspaces.get(workspace.id)?.closed).toBe(true);
    const result = await restoreArchivedWorkspace(options(workspace.id));

    expect(result.restored).toBe(true);
    if (!result.restored) throw new Error("the restore was refused");
    expect(result.workspace.lifecycle).toBe("active");
    expect(result.workspace.closed).toBe(false);
    expect(existsSync(workspace.path)).toBe(true);
    expect((await git(workspace.path, ["rev-parse", "HEAD"])).trim()).toBe(revision);
    expect((await git(workspace.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      workspace.branch,
    );
    expect(await readFile(join(workspace.path, "note.md"), "utf8")).toBe("kept in the branch\n");

    // The durable identity marker is restored, so the worktree stays recognisably this workspace.
    const adminDir = (await git(workspace.path, ["rev-parse", "--absolute-git-dir"])).trim();
    expect((await readFile(join(adminDir, "pi-workspaces", "workspace-id"), "utf8")).trim()).toBe(
      workspace.id,
    );

    // Associations, session records and the branch are preserved; nothing is deleted.
    expect(fixture.registry.associations.listForWorkspace(workspace.id)).toHaveLength(1);
    expect(fixture.registry.associations.currentWorkspaceForSession("session-recreate")).toBe(
      workspace.id,
    );
    expect(fixture.registry.sessions.get("session-recreate")).not.toBeNull();
    // The branch is preserved: it is checked out in the restored worktree, never deleted.
    expect((await git(fixture.repo, ["branch", "--list", workspace.branch ?? ""])).trim()).toBe(
      `+ ${workspace.branch}`,
    );
  });

  it("is idempotent: a second restore keeps one worktree and one journal entry", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await remove(workspace.id, false);

    const first = await restoreArchivedWorkspace(options(workspace.id));
    const second = await restoreArchivedWorkspace(options(workspace.id));

    expect(first.restored).toBe(true);
    expect(second.restored).toBe(true);
    if (!first.restored || !second.restored) throw new Error("a restore was refused");
    expect(second.workspace.lifecycle).toBe("active");
    expect(second.workspace.path).toBe(first.workspace.path);
    expect(
      (await git(fixture.repo, ["worktree", "list", "--porcelain"])).match(/^worktree /gm),
    ).toHaveLength(2);
    expect(fixture.registry.journal.list({ operation: "workspace_restore" })).toHaveLength(1);
  });

  it("refuses when the recorded revision no longer exists and offers continuation elsewhere", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await remove(workspace.id, false);
    const missing = "0".repeat(40);
    fixture.registry.workspaces.setRecoveryRevision(workspace.id, missing);

    const result = await restoreArchivedWorkspace(options(workspace.id));

    expect(result.restored).toBe(false);
    if (result.restored) throw new Error("the restore should have been refused");
    expect(result.code).toBe("revision-missing");
    expect(result.recoverable).toBe(false);
    expect(result.reason).toContain(missing);
    expect(result.continueElsewhere?.action).toBe("continueElsewhere");
    expect(result.continueElsewhere?.detail).toContain("another workspace");

    // Nothing else is created and nothing is deleted.
    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
    expect(fixture.registry.journal.list({ operation: "workspace_restore" })).toHaveLength(0);
  });

  it("fails closed on uncommitted work in the archived directory", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    const revision = (await git(workspace.path, ["rev-parse", "HEAD"])).trim();
    await archive(workspace.id);
    await writeFile(join(workspace.path, "uncommitted.txt"), "dirty\n");

    const result = await restoreArchivedWorkspace(options(workspace.id));

    expect(result.restored).toBe(false);
    if (result.restored) throw new Error("the restore should have been refused");
    expect(result.code).toBe("uncommitted-work");
    expect(result.recoverable).toBe(true);
    expect(result.continueElsewhere).toBeNull();
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
    // The uncommitted file is never discarded and the checkout never moves.
    expect(await readFile(join(workspace.path, "uncommitted.txt"), "utf8")).toBe("dirty\n");
    expect((await git(workspace.path, ["rev-parse", "HEAD"])).trim()).toBe(revision);
  });

  it("fails closed when the recorded path holds something the workspace does not own", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await remove(workspace.id, false);
    await writeFileAt(workspace.path, "foreign.txt", "not a worktree\n");

    const result = await restoreArchivedWorkspace(options(workspace.id));

    expect(result.restored).toBe(false);
    if (result.restored) throw new Error("the restore should have been refused");
    expect(result.code).toBe("unknown-state");
    expect(result.recoverable).toBe(true);
    expect(await readFile(join(workspace.path, "foreign.txt"), "utf8")).toBe("not a worktree\n");
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
    expect(fixture.registry.journal.list({ operation: "workspace_restore" })).toHaveLength(0);
  });

  it("refuses when the preserved branch no longer contains the recorded revision", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await writeFileAt(workspace.path, "note.md", "work\n");
    await commitAll(workspace.path, "workspace work");
    await remove(workspace.id, true);
    await git(fixture.repo, ["branch", "-f", workspace.branch ?? "", fixture.base]);

    const result = await restoreArchivedWorkspace(options(workspace.id));

    expect(result.restored).toBe(false);
    if (result.restored) throw new Error("the restore should have been refused");
    expect(result.code).toBe("unknown-state");
    expect(result.reason).toContain(workspace.branch ?? "");
    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
  });

  it("restores while the caller's own live lease is held and keeps that lease", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await remove(workspace.id, false);
    const lease = acquireLease(
      workspace.id,
      {
        sessionId: "caller-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: fixture.registry.dbPath },
    );

    const result = await restoreArchivedWorkspace({
      ...options(workspace.id),
      ownLease: { sessionId: "caller-session", generation: lease.generation },
    });

    expect(result.restored).toBe(true);
    if (!result.restored) throw new Error("the restore was refused");
    expect(result.workspace.lifecycle).toBe("active");
    expect(existsSync(workspace.path)).toBe(true);
    const held = getLease(workspace.id, { dbPath: fixture.registry.dbPath });
    expect(held?.ownerSessionId).toBe("caller-session");
    expect(held?.generation).toBe(lease.generation);
  });

  it("still refuses when another session holds the live lease, with or without an own session id", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await remove(workspace.id, false);
    acquireLease(
      workspace.id,
      {
        sessionId: "other-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: fixture.registry.dbPath },
    );

    for (const ownLease of [undefined, { sessionId: "caller-session", generation: 1 }] as const) {
      const result = await restoreArchivedWorkspace({
        ...options(workspace.id),
        ...(ownLease === undefined ? {} : { ownLease }),
      });
      expect(result.restored).toBe(false);
      if (result.restored) throw new Error("the restore should have been refused");
      expect(result.code).toBe("blocked");
      expect(result.reason).toContain("other-session");
      expect(result.recoverable).toBe(true);
    }
    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
    expect(fixture.registry.journal.list({ operation: "workspace_restore" })).toHaveLength(0);
    expect(getLease(workspace.id, { dbPath: fixture.registry.dbPath })?.ownerSessionId).toBe(
      "other-session",
    );
  });

  it("refuses a live lease with the caller's session id but a different generation, and the exact proof still restores and keeps the lease", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await remove(workspace.id, false);
    const foreign = acquireLease(
      workspace.id,
      {
        sessionId: "session-1",
        pid: 1,
        startMarker: processStartMarker(1),
      },
      { dbPath: fixture.registry.dbPath },
    );
    const rowBefore = fixture.registry.workspaces.get(workspace.id);
    const restoreCount = () =>
      fixture.registry.journal.list({ operation: "workspace_restore" }).length;
    expect(restoreCount()).toBe(0);

    const refused = await restoreArchivedWorkspace({
      ...options(workspace.id),
      ownLease: { sessionId: "session-1", generation: foreign.generation + 999 },
    });

    expect(refused.restored).toBe(false);
    if (refused.restored) throw new Error("the restore should have been refused");
    expect(refused.code).toBe("blocked");
    expect(refused.reason).toContain("session-1");
    expect(existsSync(workspace.path)).toBe(false);
    expect(fixture.registry.workspaces.get(workspace.id)).toEqual(rowBefore);
    expect(restoreCount()).toBe(0);
    expect(getLease(workspace.id, { dbPath: fixture.registry.dbPath })).toEqual(foreign);

    const restored = await restoreArchivedWorkspace({
      ...options(workspace.id),
      ownLease: { sessionId: "session-1", generation: foreign.generation },
    });
    expect(restored.restored).toBe(true);
    expect(existsSync(workspace.path)).toBe(true);
    expect(getLease(workspace.id, { dbPath: fixture.registry.dbPath })).toEqual(foreign);
  });

  it("refuses a workspace that is not archived", async () => {
    const workspace = await fixture.addWorkspace({ lifecycle: "active" });
    await archive(workspace.id);
    fixture.registry.workspaces.setLifecycle(workspace.id, "suspended");

    const result = await restoreArchivedWorkspace(options(workspace.id));

    expect(result.restored).toBe(false);
    if (result.restored) throw new Error("the restore should have been refused");
    expect(result.code).toBe("not-archived");
    expect(result.reason).toContain("suspended");
  });
});
