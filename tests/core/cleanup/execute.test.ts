import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CleanupPreview } from "../../../src/core/cleanup/index.ts";
import { executeCleanup, previewCleanup } from "../../../src/core/cleanup/index.ts";
import { archiveWorkspace, removeWorkspace } from "../../../src/core/lifecycle/index.ts";
import { git } from "../git/helpers.ts";
import { dirtyWorkspace, setupCleanup } from "./helpers.ts";

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function preview(fixture: Awaited<ReturnType<typeof setupCleanup>>): Promise<CleanupPreview> {
  return previewCleanup({
    scope: "project",
    repoPath: fixture.repo,
    registry: fixture.registry,
    config: fixture.config,
    lockDir: fixture.stateDir,
  });
}

describe("executeCleanup", () => {
  it("retires an empty provisional workspace without deleting its branch or sessions", async () => {
    const fixture = await setupCleanup();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "empty-ws" });
      const sessionFile = join(fixture.stateDir, "session.jsonl");
      await writeFile(sessionFile, '{"message":"history"}\n');
      fixture.addSession(workspace.id, { file: sessionFile, meaningful: false });
      const branch = workspace.branch ?? "";

      const plan = await preview(fixture);
      const summary = await executeCleanup({
        plan,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      expect(summary.removed).toEqual([workspace.id]);
      expect(summary.archived).toEqual([]);
      expect(summary.skipped).toEqual([]);
      expect(summary.failed).toEqual([]);
      expect(summary.preservedSessions).toBe(1);
      expect(summary.sessionDeletions).toBe(0);
      expect(summary.cancelled).toBe(false);

      expect(await exists(workspace.path)).toBe(false);
      expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
      const branches = await git(fixture.repo, ["branch", "--list", branch]);
      expect(branches).toContain(branch);
      expect(await exists(sessionFile)).toBe(true);

      const tombstones = fixture.registry.journal.list({
        scope: `workspace:${workspace.id}`,
        operation: "workspace_tombstone",
      });
      expect(tombstones.length).toBeGreaterThan(0);
      const cleanupEntries = fixture.registry.journal.list({
        operation: "workspace_cleanup",
        state: "completed",
      });
      expect(cleanupEntries).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it("archives a workspace that holds a meaningful conversation", async () => {
    const fixture = await setupCleanup();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "used-ws" });
      fixture.addSession(workspace.id, { meaningful: true, name: "kept conversation" });

      const summary = await executeCleanup({
        plan: await preview(fixture),
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      expect(summary.archived).toEqual([workspace.id]);
      expect(summary.removed).toEqual([]);
      expect(summary.preservedSessions).toBe(1);
      expect(summary.sessionDeletions).toBe(0);
      expect(await exists(workspace.path)).toBe(true);
      expect(fixture.registry.workspaces.get(workspace.id)?.lifecycle).toBe("archived");
      const sessionId =
        fixture.registry.associations.listForWorkspace(workspace.id)[0]?.sessionId ?? "";
      expect(fixture.registry.sessions.get(sessionId)?.name).toBe("kept conversation");
    } finally {
      await fixture.cleanup();
    }
  });

  it("skips protected workspaces even when the plan claims they are eligible", async () => {
    const fixture = await setupCleanup();
    try {
      const manual = await fixture.addWorkspace({
        displayName: "manual-ws",
        provenance: "manual",
        namingSource: "manual",
      });
      const plan = await preview(fixture);
      const tampered: CleanupPreview = {
        ...plan,
        groups: plan.groups.map((group) => ({
          ...group,
          workspaces: group.workspaces.map((entry) => ({
            ...entry,
            eligible: true,
            action: "retire" as const,
            reasons: [],
          })),
        })),
      };

      const summary = await executeCleanup({
        plan: tampered,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      expect(summary.removed).toEqual([]);
      expect(summary.skipped).toHaveLength(1);
      expect(summary.skipped[0]?.workspaceId).toBe(manual.id);
      expect(summary.skipped[0]?.reason).toContain("provenance:manual");
      expect(await exists(manual.path)).toBe(true);
      expect(fixture.registry.workspaces.get(manual.id)?.lifecycle).toBe("active");
    } finally {
      await fixture.cleanup();
    }
  });

  it("skips a candidate whose state changed since the preview", async () => {
    const fixture = await setupCleanup();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "dirty-later" });
      const plan = await preview(fixture);
      expect(plan.groups[0]?.workspaces[0]?.action).toBe("retire");
      await dirtyWorkspace(workspace.path);

      const summary = await executeCleanup({
        plan,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      expect(summary.removed).toEqual([]);
      expect(summary.skipped).toHaveLength(1);
      expect(summary.skipped[0]?.reason).toContain("uncommitted-work");
      expect(await exists(workspace.path)).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("cancels between candidates", async () => {
    const fixture = await setupCleanup();
    try {
      const first = await fixture.addWorkspace({ displayName: "first-ws" });
      const second = await fixture.addWorkspace({ displayName: "second-ws" });
      const plan = await preview(fixture);
      const controller = new AbortController();
      const summary = await executeCleanup({
        plan,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
        cancel: controller.signal,
        removal: {
          async remove(options) {
            const result = await removeWorkspace(options);
            controller.abort();
            return result;
          },
          archive: archiveWorkspace,
        },
      });

      expect(summary.cancelled).toBe(true);
      expect(summary.removed).toHaveLength(1);
      const untouched = [first.id, second.id].filter((id) => !summary.removed.includes(id));
      expect(untouched).toHaveLength(1);
      expect(await exists(untouched[0] === first.id ? first.path : second.path)).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("stops before acting when the signal is already aborted", async () => {
    const fixture = await setupCleanup();
    try {
      await fixture.addWorkspace({ displayName: "first-ws" });
      const controller = new AbortController();
      controller.abort();
      const summary = await executeCleanup({
        plan: await preview(fixture),
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
        cancel: controller.signal,
      });
      expect(summary.cancelled).toBe(true);
      expect(summary.removed).toEqual([]);
      expect(summary.archived).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("journals a failure independently and retries without duplicate deletion", async () => {
    const fixture = await setupCleanup();
    try {
      const failing = await fixture.addWorkspace({ displayName: "failing-ws" });
      const other = await fixture.addWorkspace({ displayName: "other-ws" });
      const plan = await preview(fixture);
      expect(plan.groups[0]?.workspaces).toHaveLength(2);

      const first = await executeCleanup({
        plan,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
        removal: {
          async remove(options) {
            if (options.workspaceId === failing.id) throw new Error("simulated removal failure");
            return removeWorkspace(options);
          },
          archive: archiveWorkspace,
        },
      });

      expect(first.failed).toHaveLength(1);
      expect(first.failed[0]?.workspaceId).toBe(failing.id);
      expect(first.failed[0]?.reason).toContain("simulated removal failure");
      expect(first.removed).toHaveLength(1);
      expect(first.removed[0]).toBe(other.id);
      expect(await exists(failing.path)).toBe(true);
      const failed = fixture.registry.journal.list({
        operation: "workspace_cleanup",
        state: "failed",
      });
      expect(failed).toHaveLength(1);

      const retry = await executeCleanup({
        plan,
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      expect(retry.failed).toEqual([]);
      expect(retry.removed).toEqual([failing.id]);
      expect(retry.skipped.map((entry) => entry.workspaceId)).toEqual([other.id]);
      expect(await exists(failing.path)).toBe(false);
      const removedEntries = fixture.registry.journal.list({
        operation: "workspace_cleanup",
        state: "completed",
      });
      expect(removedEntries).toHaveLength(2);
    } finally {
      await fixture.cleanup();
    }
  });

  it("reports a zero session deletion count even when sessions exist", async () => {
    const fixture = await setupCleanup();
    try {
      const workspace = await fixture.addWorkspace({ displayName: "session-ws" });
      const sessionDir = join(fixture.stateDir, "sessions");
      await mkdir(sessionDir, { recursive: true });
      const sessionFile = join(sessionDir, "abc.jsonl");
      await writeFile(sessionFile, '{"message":"hello"}\n');
      fixture.addSession(workspace.id, { meaningful: true, file: sessionFile });

      const summary = await executeCleanup({
        plan: await preview(fixture),
        registry: fixture.registry,
        config: fixture.config,
        lockDir: fixture.stateDir,
      });

      expect(summary.sessionDeletions).toBe(0);
      expect(summary.preservedSessions).toBe(1);
      expect(await readFile(sessionFile, "utf8")).toBe('{"message":"hello"}\n');
    } finally {
      await fixture.cleanup();
    }
  });
});
