import { describe, expect, it } from "vitest";
import {
  evaluateWriteGuard,
  isWriteCapableTool,
  MISSING_WORKSPACE_REASON,
  PRIMARY_CHECKOUT_REASON,
} from "../../lib/guard.ts";
import type { SessionBinding } from "../../lib/runtime.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { workspaceRecord } from "./fake.ts";

function managed(record: Partial<WorkspaceRecord> = {}): SessionBinding {
  return { kind: "managed", workspace: workspaceRecord(record) };
}

describe("isWriteCapableTool", () => {
  it("recognises the built-in write family and write-family prefixes", () => {
    for (const name of ["edit", "write", "patch", "apply_patch", "write_file", "edit_file"]) {
      expect(isWriteCapableTool(name)).toBe(true);
    }
  });

  it("keeps read-only tools allowed", () => {
    for (const name of ["read", "grep", "find", "ls", "bash"]) {
      expect(isWriteCapableTool(name)).toBe(false);
    }
  });
});

describe("evaluateWriteGuard", () => {
  it("blocks write-family tools in an unbound primary checkout", () => {
    const result = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: { kind: "primary", primaryPath: "/repo" },
      hasLease: false,
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("primary checkout");
    expect(result?.reason).toContain("pi-workspaces");
  });

  it("allows read-only tools in the primary checkout", () => {
    expect(
      evaluateWriteGuard({
        enabled: true,
        toolName: "read",
        binding: { kind: "primary", primaryPath: "/repo" },
        hasLease: false,
      }),
    ).toBeNull();
  });

  it("allows writes in a managed workspace that holds the writer lease", () => {
    expect(
      evaluateWriteGuard({
        enabled: true,
        toolName: "edit",
        binding: managed(),
        hasLease: true,
      }),
    ).toBeNull();
  });

  it("blocks writes in a managed workspace without the lease", () => {
    const result = evaluateWriteGuard({
      enabled: true,
      toolName: "edit",
      binding: managed(),
      hasLease: false,
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("lease");
  });

  it("blocks writes when the recorded workspace is missing", () => {
    const result = evaluateWriteGuard({
      enabled: true,
      toolName: "write_file",
      binding: { kind: "missing", workspace: workspaceRecord(), path: "/tmp/gone", reasons: [] },
      hasLease: false,
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("missing");
  });

  it("is a no-op when the extension is disabled", () => {
    expect(
      evaluateWriteGuard({
        enabled: false,
        toolName: "write",
        binding: { kind: "primary", primaryPath: "/repo" },
        hasLease: false,
      }),
    ).toBeNull();
  });

  it("does not block when no primary checkout could be resolved", () => {
    expect(
      evaluateWriteGuard({
        enabled: true,
        toolName: "write",
        binding: { kind: "unavailable", reason: "not a git repository" },
        hasLease: false,
      }),
    ).toBeNull();
  });

  it("keeps the message templates stable for the commands and diagnostics", () => {
    expect(PRIMARY_CHECKOUT_REASON).toContain("pi-workspaces");
    expect(MISSING_WORKSPACE_REASON).toContain("/workspace");
    expect(MISSING_WORKSPACE_REASON).toContain("press V");
  });

  it("tells the user to resend the prompt or open /workspace, not to use the launcher", () => {
    expect(PRIMARY_CHECKOUT_REASON).toContain("primary checkout");
    expect(PRIMARY_CHECKOUT_REASON).toContain("send your prompt again");
    expect(PRIMARY_CHECKOUT_REASON).toContain("/workspace");
    expect(PRIMARY_CHECKOUT_REASON).not.toContain("launcher");
  });
});
