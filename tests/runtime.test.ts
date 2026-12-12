import { describe, expect, it } from "vitest";
import { classifySessionCwd } from "../lib/runtime.ts";
import type { WorkspaceRecord } from "../lib/types.ts";

function workspace(overrides: Partial<WorkspaceRecord> = {}): WorkspaceRecord {
  const now = Date.UTC(2026, 0, 1);
  return {
    id: "ws-1",
    repositoryId: "repo-1",
    kind: "root",
    provenance: "manual",
    lifecycle: "active",
    creationState: "created",
    displayName: "feature",
    namingSource: "manual",
    path: "/tmp/repo-worktrees/feature-1",
    previousPaths: [],
    branch: "feature",
    baseRevision: "abc1234",
    recoveryRevision: null,
    gitAdminDir: null,
    primaryOdd: null,
    associatedOdds: [],
    activeOdd: null,
    parentWorkspaceId: null,
    pendingMove: null,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    ...overrides,
  };
}

describe("session cwd classification", () => {
  it("calls a method-form pathExists bound to its own object", () => {
    const managed = workspace();
    // The public contract calls `pathExists` as a method of the classification input, so a caller
    // may rely on `this`; the classification must call it bound, never as a free function.
    const input = {
      cwd: managed.path,
      primaryPath: "/tmp/repo",
      workspaces: [managed],
      checked: [] as string[],
      pathExists(path: string): boolean {
        this.checked.push(path);
        return true;
      },
    };

    const method = classifySessionCwd(input);
    const arrow = classifySessionCwd({
      cwd: managed.path,
      primaryPath: "/tmp/repo",
      workspaces: [managed],
      pathExists: (path) => input.pathExists(path),
    });

    expect(method).toEqual({ kind: "managed", workspace: managed });
    expect(method).toEqual(arrow);
    expect(input.checked.length).toBeGreaterThan(0);
  });
});
