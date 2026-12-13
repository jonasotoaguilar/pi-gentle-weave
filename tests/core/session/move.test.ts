import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireLease, processStartMarker } from "../../../lib/registry/index.ts";
import {
  gatePendingMoveToolCall,
  moveConversation,
  movedModelMessage,
  movedNotice,
  staleContextNotice,
} from "../../../lib/session/index.ts";
import { setupSession } from "./helpers.ts";

describe("moveConversation", () => {
  it("records the association move and reports stale context", async () => {
    const fixture = await setupSession();
    try {
      const source = await fixture.addWorkspace({ displayName: "source-ws" });
      const target = await fixture.addWorkspace({ displayName: "target-ws" });
      fixture.associate("session-1", source.id, source.path);
      await writeFile(join(source.path, "work-in-progress.txt"), "uncommitted\n");

      const result = await moveConversation({
        sessionId: "session-1",
        fromWorkspaceId: source.id,
        toWorkspaceId: target.id,
        registry: fixture.registry,
      });

      expect(result.moved).toBe(true);
      expect(result.association?.workspaceId).toBe(target.id);
      expect(result.association?.cwd).toBe(target.path);
      expect(fixture.registry.associations.currentWorkspaceForSession("session-1")).toBe(target.id);
      const history = fixture.registry.associations.listForSession("session-1");
      expect(history.map((entry) => entry.workspaceId)).toEqual([source.id, target.id]);

      const event = result.contextEvent;
      expect(event?.type).toBe("workspace_context_moved");
      expect(event?.fromPath).toBe(source.path);
      expect(event?.toPath).toBe(target.path);
      expect(event?.staleAbsolutePaths).toBe(true);
      expect(event?.preserved).toContain("the source branch and its commits");
      expect(event?.message).toContain(source.path);
      expect(event?.message).toContain(target.path);
      expect(event?.message).toContain("stale");

      // Nothing is copied or merged: the uncommitted file stays in the source workspace.
      await expect(readFile(join(target.path, "work-in-progress.txt"), "utf8")).rejects.toThrow();
      expect(await readFile(join(source.path, "work-in-progress.txt"), "utf8")).toBe(
        "uncommitted\n",
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses to move into a workspace held by another session", async () => {
    const fixture = await setupSession();
    try {
      const source = await fixture.addWorkspace({ displayName: "source-ws" });
      const target = await fixture.addWorkspace({ displayName: "target-ws" });
      fixture.associate("session-2", source.id, source.path);
      acquireLease(
        target.id,
        {
          sessionId: "another-session",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath: fixture.registry.dbPath },
      );

      const result = await moveConversation({
        sessionId: "session-2",
        fromWorkspaceId: source.id,
        toWorkspaceId: target.id,
        registry: fixture.registry,
      });
      expect(result.moved).toBe(false);
      expect(result.contextEvent).toBeNull();
      expect(result.reason).toContain("leased");
      expect(fixture.registry.associations.currentWorkspaceForSession("session-2")).toBe(source.id);
    } finally {
      await fixture.cleanup();
    }
  });

  it("allows a workspace leased by the same session", async () => {
    const fixture = await setupSession();
    try {
      const source = await fixture.addWorkspace({ displayName: "source-ws" });
      const target = await fixture.addWorkspace({ displayName: "target-ws" });
      fixture.associate("session-3", source.id, source.path);
      acquireLease(
        target.id,
        { sessionId: "session-3", pid: process.pid, startMarker: processStartMarker(process.pid) },
        { dbPath: fixture.registry.dbPath },
      );

      const result = await moveConversation({
        sessionId: "session-3",
        fromWorkspaceId: source.id,
        toWorkspaceId: target.id,
        registry: fixture.registry,
      });
      expect(result.moved).toBe(true);
      expect(result.association?.workspaceId).toBe(target.id);
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses a move whose source is not the current association", async () => {
    const fixture = await setupSession();
    try {
      const source = await fixture.addWorkspace({ displayName: "source-ws" });
      const other = await fixture.addWorkspace({ displayName: "other-ws" });
      const target = await fixture.addWorkspace({ displayName: "target-ws" });
      fixture.associate("session-4", other.id, other.path);

      const result = await moveConversation({
        sessionId: "session-4",
        fromWorkspaceId: source.id,
        toWorkspaceId: target.id,
        registry: fixture.registry,
      });
      expect(result.moved).toBe(false);
      expect(result.reason).toContain("current association");
      expect(fixture.registry.associations.currentWorkspaceForSession("session-4")).toBe(other.id);
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses a move for an unregistered session", async () => {
    const fixture = await setupSession();
    try {
      const source = await fixture.addWorkspace({ displayName: "source-ws" });
      const target = await fixture.addWorkspace({ displayName: "target-ws" });
      fixture.associate("session-7", source.id, source.path);
      const result = await moveConversation({
        sessionId: "unknown-session",
        fromWorkspaceId: source.id,
        toWorkspaceId: target.id,
        registry: fixture.registry,
      });
      expect(result.moved).toBe(false);
      expect(result.reason).toContain("not registered");
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses to move into an archived workspace", async () => {
    const fixture = await setupSession();
    try {
      const source = await fixture.addWorkspace({ displayName: "source-ws" });
      const target = await fixture.addWorkspace({ displayName: "target-ws" });
      fixture.registry.workspaces.setLifecycle(target.id, "archived");
      fixture.associate("session-5", source.id, source.path);

      const result = await moveConversation({
        sessionId: "session-5",
        fromWorkspaceId: source.id,
        toWorkspaceId: target.id,
        registry: fixture.registry,
      });
      expect(result.moved).toBe(false);
      expect(result.reason).toContain("archived");
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses to move into a child workspace", async () => {
    const fixture = await setupSession();
    try {
      const source = await fixture.addWorkspace({ displayName: "source-ws" });
      const child = await fixture.addWorkspace({
        displayName: "child-ws",
        kind: "worker",
        provenance: "delegated",
        parentWorkspaceId: source.id,
      });
      fixture.associate("session-6", source.id, source.path);

      const result = await moveConversation({
        sessionId: "session-6",
        fromWorkspaceId: source.id,
        toWorkspaceId: child.id,
        registry: fixture.registry,
      });
      expect(result.moved).toBe(false);
      expect(result.reason).toContain("child");
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("staleContextNotice", () => {
  it("returns the exact user-visible payload for a moved conversation", () => {
    const notice = staleContextNotice({
      fromWorkspaceId: "ws-old",
      toWorkspaceId: "ws-new",
      fromPath: "/repo/.pi-worktrees/project-1a2b",
      toPath: "/repo/project-worktrees/feature-1a2b",
    });
    expect(notice).toEqual({
      type: "workspace_context_moved",
      fromWorkspaceId: "ws-old",
      toWorkspaceId: "ws-new",
      fromPath: "/repo/.pi-worktrees/project-1a2b",
      toPath: "/repo/project-worktrees/feature-1a2b",
      preserved: [
        "the source branch and its commits",
        "uncommitted changes in the source workspace",
        "the conversation association history",
      ],
      staleAbsolutePaths: true,
      message:
        "The conversation moved from /repo/.pi-worktrees/project-1a2b to " +
        "/repo/project-worktrees/feature-1a2b. Nothing was copied or merged: files, commits and " +
        "uncommitted changes stay in /repo/.pi-worktrees/project-1a2b. Previous file reads and " +
        "absolute paths recorded before the move are stale; re-read any file you still need " +
        "before relying on it. Preserved in the source workspace: the source branch and its " +
        "commits, uncommitted changes in the source workspace, the conversation association " +
        "history.",
    });
  });
});

describe("pending move gate (I4)", () => {
  const pending = {
    workspaceId: "ws-target",
    oddPath: "odd/tasks/feature.md",
    kind: "created" as const,
    toolCallId: "originating-call",
    at: 1,
  };

  it("does not block when no move is pending", () => {
    expect(
      gatePendingMoveToolCall({ pendingMove: null, toolCallId: "any", targetPath: "/tmp/ws" }),
    ).toBeNull();
  });

  it("does not block the originating call", () => {
    expect(
      gatePendingMoveToolCall({
        pendingMove: pending,
        toolCallId: "originating-call",
        targetPath: "/tmp/ws-target",
      }),
    ).toBeNull();
  });

  it("blocks every other call with terminate and a one-line reason naming the target", () => {
    const result = gatePendingMoveToolCall({
      pendingMove: pending,
      toolCallId: "later-call",
      targetPath: "/tmp/ws-target",
    });
    expect(result).toMatchObject({ block: true, terminate: true });
    expect(result?.reason).toContain("/tmp/ws-target");
    expect(result?.reason).not.toContain("\n");
  });
});

describe("moved messages (I5)", () => {
  const workspace = {
    displayName: "feature-ws",
    path: "/tmp/ws-feature",
    branch: "feature",
  };

  it("the user notice is info and names name, path, branch and ODD", () => {
    const notice = movedNotice({ workspace, oddPath: "odd/tasks/feature.md" });
    expect(notice.kind).toBe("info");
    expect(notice.message).toContain(
      "moved to feature-ws (/tmp/ws-feature) on branch feature for odd/tasks/feature.md",
    );
  });

  it("the model message states cwd, branch, ODD location and staleness", () => {
    const text = movedModelMessage({
      workspace,
      oddPath: "odd/tasks/feature.md",
      fromPath: "/tmp/repo",
    });
    expect(text).toContain("/tmp/ws-feature");
    expect(text).toContain("feature");
    expect(text).toContain("odd/tasks/feature.md");
    expect(text).toContain("stale");
    expect(text).toContain("re-read");
  });
});
