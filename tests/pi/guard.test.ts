import { describe, expect, it, vi } from "vitest";
import { bashBranchSwitchTargets, bashSwitchesBranch } from "../../lib/bash-writes.ts";
import {
  evaluateWriteGuard,
  isWriteCapableTool,
  MISSING_WORKSPACE_REASON,
  PRIMARY_CLAIM_WORKTREE_ONLY_REASON,
  primaryCheckoutReason,
  UNKNOWN_PRIMARY_BRANCH_REASON,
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
  it("blocks a write in the primary checkout when it has the principal branch checked out", () => {
    const result = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: { kind: "primary", primaryPath: "/repo" },
      hasLease: false,
      primaryBranch: "main",
      principalBranch: "main",
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("primary checkout");
    expect(result?.reason).toContain("Blocked:");
    expect(result?.reason).toContain("the primary checkout has 'main' checked out");
    expect(result?.reason).toContain("if no other session owns it");
    expect(result?.reason).not.toContain("Nothing was written; read-only tools keep working.");
  });

  it("offers exactly the two ways out and asks for no ODD", () => {
    for (const toolName of ["write", "edit"]) {
      const result = evaluateWriteGuard({
        enabled: true,
        toolName,
        binding: { kind: "primary", primaryPath: "/repo" },
        hasLease: false,
        primaryBranch: "main",
        principalBranch: "main",
      });
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain("switch branches");
      expect(result?.reason).toContain("Write an ODD at odd/tasks/<feature>.md");
      expect(result?.reason).not.toContain("create the ODD first");
      expect(result?.reason).not.toMatch(/warning/i);
    }
  });

  it("allows a primary-checkout write when every target is gitignored", () => {
    const result = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: { kind: "primary", primaryPath: "/repo" },
      hasLease: false,
      primaryBranch: "main",
      principalBranch: "main",
      toolInput: { path: "/repo/.pi/doc.md" },
      ignoredTargets: ["/repo/.pi/doc.md"],
    });
    expect(result).toBeNull();
  });

  it("still blocks when a target is not ignored, unreadable or not on the primary binding", () => {
    const mixed = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: { kind: "primary", primaryPath: "/repo" },
      hasLease: false,
      primaryBranch: "main",
      principalBranch: "main",
      toolInput: { paths: ["/repo/.pi/doc.md", "/repo/src/a.ts"] },
      ignoredTargets: ["/repo/.pi/doc.md"],
    });
    expect(mixed?.block).toBe(true);
    const unreadable = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: { kind: "primary", primaryPath: "/repo" },
      hasLease: false,
      primaryBranch: "main",
      principalBranch: "main",
      ignoredTargets: ["/repo/.pi/doc.md"],
    });
    expect(unreadable?.block).toBe(true);
    const managedNoLease = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: managed(),
      hasLease: false,
      toolInput: { path: "/tmp/managed/workspace-1/.pi/doc.md" },
      ignoredTargets: ["/tmp/managed/workspace-1/.pi/doc.md"],
    });
    expect(managedNoLease?.block).toBe(true);
  });

  it("keeps failing closed for gitignored targets when the branch cannot be read", () => {
    const result = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: { kind: "primary", primaryPath: "/repo" },
      hasLease: false,
      primaryBranch: null,
      principalBranch: "main",
      toolInput: { path: "/repo/.pi/doc.md" },
      ignoredTargets: ["/repo/.pi/doc.md"],
    });
    expect(result).toEqual({ block: true, reason: UNKNOWN_PRIMARY_BRANCH_REASON });
  });

  it("allows the same write when the primary checkout is on another branch", () => {
    expect(
      evaluateWriteGuard({
        enabled: true,
        toolName: "write",
        binding: { kind: "primary", primaryPath: "/repo" },
        hasLease: false,
        primaryBranch: "fix/typo",
        principalBranch: "main",
      }),
    ).toBeNull();
  });

  it("for a primary binding on the principal branch, allows writes to a registered ODD worktree in protectedPaths", () => {
    const worktree = "/home/jona/dev/projects/.pi-worktrees/example/feature";
    const base = {
      enabled: true,
      binding: { kind: "primary", primaryPath: "/repo" } as SessionBinding,
      hasLease: false,
      primaryBranch: "main",
      principalBranch: "main",
      cwd: "/repo",
      protectedPaths: ["/repo", worktree],
    };
    expect(
      evaluateWriteGuard({
        ...base,
        toolName: "write",
        toolInput: { path: `${worktree}/src.ts` },
      }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...base,
        toolName: "bash",
        toolInput: { command: `echo x > ${worktree}/src.ts` },
      }),
    ).toBeNull();
    // The same calls inside the primary checkout itself stay blocked.
    expect(
      evaluateWriteGuard({ ...base, toolName: "write", toolInput: { path: "/repo/src.ts" } })
        ?.block,
    ).toBe(true);
    expect(
      evaluateWriteGuard({
        ...base,
        toolName: "bash",
        toolInput: { command: "echo x > src.ts" },
      })?.block,
    ).toBe(true);
    // Unreadable targets still fail closed, and another branch still allows the primary checkout.
    expect(
      evaluateWriteGuard({ ...base, toolName: "write", toolInput: { patch: "raw" } })?.block,
    ).toBe(true);
    expect(
      evaluateWriteGuard({
        ...base,
        primaryBranch: "fix/typo",
        toolName: "write",
        toolInput: { path: "/repo/src.ts" },
      }),
    ).toBeNull();
  });

  it("fails closed when the primary checkout branch cannot be read", () => {
    const result = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: { kind: "primary", primaryPath: "/repo" },
      hasLease: false,
      primaryBranch: null,
      principalBranch: "main",
    });
    expect(result).toEqual({ block: true, reason: UNKNOWN_PRIMARY_BRANCH_REASON });
    expect(UNKNOWN_PRIMARY_BRANCH_REASON).toContain("could not be read");
    expect(UNKNOWN_PRIMARY_BRANCH_REASON).not.toMatch(/\/workspace/);
    expect(UNKNOWN_PRIMARY_BRANCH_REASON).not.toContain(
      "Nothing was written; read-only tools keep working.",
    );
  });

  it("keeps decisions unchanged for the existing blocked cases", () => {
    // Managed without the home lease: blocked, without naming any slash command.
    const noLease = evaluateWriteGuard({
      enabled: true,
      toolName: "edit",
      binding: managed(),
      hasLease: false,
    });
    expect(noLease?.block).toBe(true);
    expect(noLease?.reason).toContain("lease");
    expect(noLease?.reason).toContain("another session may own it");
    expect(noLease?.reason).toContain("Try again once it finishes");
    expect(noLease?.reason).not.toMatch(/\/workspace/);
    expect(noLease?.reason?.length).toBeLessThanOrEqual(160);
    // Missing workspace: never blocked; the ODD route auto-recovers on demand.
    const missing = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: { kind: "missing", workspace: workspaceRecord(), path: "/tmp/gone", reasons: [] },
      hasLease: false,
    });
    expect(missing).toBeNull();
    // Unavailable (no protected checkout resolved): allowed, as before.
    expect(
      evaluateWriteGuard({
        enabled: true,
        toolName: "write",
        binding: { kind: "unavailable", reason: "not a git repository" },
        hasLease: false,
      }),
    ).toBeNull();
    // Unmanaged: allowed, as before.
    expect(
      evaluateWriteGuard({
        enabled: true,
        toolName: "write",
        binding: { kind: "unmanaged", path: "/elsewhere" },
        hasLease: false,
      }),
    ).toBeNull();
  });

  it("allows read-only tools under every binding", () => {
    const bindings: SessionBinding[] = [
      { kind: "primary", primaryPath: "/repo" },
      managed(),
      { kind: "missing", workspace: workspaceRecord(), path: "/tmp/gone", reasons: [] },
      { kind: "unmanaged", path: "/elsewhere" },
      { kind: "unavailable", reason: "not a git repository" },
    ];
    for (const binding of bindings) {
      for (const hasLease of [false, true]) {
        expect(
          evaluateWriteGuard({ enabled: true, toolName: "read", binding, hasLease }),
        ).toBeNull();
      }
    }
  });

  it("does not block read-only bash in any binding", () => {
    expect(isWriteCapableTool("bash")).toBe(false);
    const bindings: SessionBinding[] = [
      { kind: "primary", primaryPath: "/repo" },
      managed(),
      { kind: "missing", workspace: workspaceRecord(), path: "/tmp/gone", reasons: [] },
      { kind: "unmanaged", path: "/elsewhere" },
      { kind: "unavailable", reason: "not a git repository" },
    ];
    for (const binding of bindings) {
      expect(
        evaluateWriteGuard({
          enabled: true,
          toolName: "bash",
          binding,
          hasLease: false,
          primaryBranch: "main",
          principalBranch: "main",
          toolInput: { command: "git status && cat README.md" },
        }),
      ).toBeNull();
    }
  });

  it("does not block an unknown tool name that the existing list does not cover", () => {
    // The guard receives no tool input, so a hypothetical path field on an
    // unknown tool cannot make it write-capable; only the name list decides.
    expect(isWriteCapableTool("frobnicate")).toBe(false);
    expect(
      evaluateWriteGuard({
        enabled: true,
        toolName: "frobnicate",
        binding: { kind: "primary", primaryPath: "/repo" },
        hasLease: false,
      }),
    ).toBeNull();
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

  it("allows writes when the recorded workspace is missing", () => {
    const result = evaluateWriteGuard({
      enabled: true,
      toolName: "write_file",
      binding: { kind: "missing", workspace: workspaceRecord(), path: "/tmp/gone", reasons: [] },
      hasLease: false,
    });
    expect(result).toBeNull();
    expect(MISSING_WORKSPACE_REASON).not.toMatch(/\/workspace/);
  });

  it("under a missing binding still refuses a write into the primary checkout on the principal branch", () => {
    const base = {
      enabled: true,
      binding: {
        kind: "missing",
        workspace: workspaceRecord(),
        path: "/tmp/gone",
        reasons: [],
      } as SessionBinding,
      hasLease: false,
      primaryPath: "/repo",
      cwd: "/repo",
      protectedPaths: ["/repo", "/tmp/gone"],
    };
    const blocked = evaluateWriteGuard({
      ...base,
      toolName: "write",
      primaryBranch: "main",
      principalBranch: "main",
      toolInput: { path: "/repo/src.ts" },
    });
    expect(blocked).toEqual({ block: true, reason: primaryCheckoutReason("main") });
    // Branch unreadable fails closed for a primary target, as for a primary binding.
    expect(
      evaluateWriteGuard({
        ...base,
        toolName: "write",
        primaryBranch: null,
        principalBranch: "main",
        toolInput: { path: "/repo/src.ts" },
      }),
    ).toEqual({ block: true, reason: UNKNOWN_PRIMARY_BRANCH_REASON });
    // Another branch, a target outside the primary checkout, and the recorded missing
    // workspace itself (restored on demand by the route) all stay allowed.
    expect(
      evaluateWriteGuard({
        ...base,
        toolName: "write",
        primaryBranch: "fix/typo",
        principalBranch: "main",
        toolInput: { path: "/repo/src.ts" },
      }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...base,
        toolName: "write",
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { path: "/tmp/notes.md" },
      }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...base,
        toolName: "write",
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { path: "/tmp/gone/notes.txt" },
      }),
    ).toBeNull();
    // A gitignored primary target keeps the primary exemption; a tracked sibling blocks.
    expect(
      evaluateWriteGuard({
        ...base,
        toolName: "write",
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { path: "/repo/.pi/doc.md" },
        ignoredTargets: ["/repo/.pi/doc.md"],
      }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...base,
        toolName: "write",
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { paths: ["/repo/.pi/doc.md", "/repo/src/a.ts"] },
        ignoredTargets: ["/repo/.pi/doc.md"],
      })?.block,
    ).toBe(true);
  });

  it("under a missing binding refuses a bash write into the primary checkout but not into the missing workspace", () => {
    const base = {
      enabled: true,
      toolName: "bash",
      binding: {
        kind: "missing",
        workspace: workspaceRecord(),
        path: "/tmp/gone",
        reasons: [],
      } as SessionBinding,
      hasLease: false,
      primaryPath: "/repo",
      primaryBranch: "main",
      principalBranch: "main",
      cwd: "/repo",
      protectedPaths: ["/repo", "/tmp/gone"],
    };
    expect(evaluateWriteGuard({ ...base, toolInput: { command: "echo x > src.ts" } })).toEqual({
      block: true,
      reason: primaryCheckoutReason("main"),
    });
    expect(
      evaluateWriteGuard({ ...base, toolInput: { command: "touch /tmp/gone/notes.txt" } }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...base,
        primaryBranch: "fix/typo",
        toolInput: { command: "echo x > src.ts" },
      }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...base,
        primaryBranch: null,
        toolInput: { command: "echo x > src.ts" },
      }),
    ).toEqual({ block: true, reason: UNKNOWN_PRIMARY_BRANCH_REASON });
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
    expect(primaryCheckoutReason("main")).toContain("Blocked:");
    expect(primaryCheckoutReason("main").length).toBeLessThanOrEqual(160);
    expect(UNKNOWN_PRIMARY_BRANCH_REASON.length).toBeLessThanOrEqual(160);
    expect(MISSING_WORKSPACE_REASON.length).toBeLessThanOrEqual(160);
    expect(MISSING_WORKSPACE_REASON).not.toMatch(/\/workspace/);
    expect(MISSING_WORKSPACE_REASON).not.toContain("press V");
  });

  it("names the next step instead of only refusing, in one or two lines and without warning wording", () => {
    const reason = primaryCheckoutReason("main");
    expect(reason).toContain("primary checkout");
    expect(reason).toContain("odd/tasks/<feature>.md");
    expect(reason).toContain("switch branches");
    expect(reason).toContain("worktree");
    expect(reason).not.toContain("Nothing was written; read-only tools keep working.");
    expect(reason.split("\n").length).toBeLessThanOrEqual(2);
    expect(reason).not.toMatch(/warning/i);
    expect(reason).not.toContain("launcher");
  });
});

describe("bash writes in the primary-checkout guard (heuristic)", () => {
  const primaryBase = {
    enabled: true,
    toolName: "bash",
    binding: { kind: "primary", primaryPath: "/repo" } as SessionBinding,
    hasLease: false,
    primaryBranch: "main",
    principalBranch: "main",
    cwd: "/repo",
    protectedPaths: ["/repo"],
  };

  it("blocks detected bash writes inside the primary checkout on the principal branch", () => {
    for (const command of [
      "echo x > README.md",
      "echo x >> src/a.ts",
      "cat <<'EOF' > notes.md\nhello\nEOF",
      "sed -i 's/a/b/' README.md",
      "rm README.md",
      "touch new.txt",
      "git commit -m x",
      "python3 - <<'PY'\nfrom pathlib import Path\np = Path(\"lib/tui/view.ts\")\np.write_text(p.read_text())\nPY",
      "sh -c 'echo x > README.md'",
    ]) {
      const result = evaluateWriteGuard({ ...primaryBase, toolInput: { command } });
      expect(result?.block, command).toBe(true);
      expect(result?.reason, command).toBe(primaryCheckoutReason("main"));
    }
  });

  it("allows read-only bash, unknown CLI/downloads and writes outside the protected checkout", () => {
    for (const command of [
      "ls -la",
      "git status && cat README.md",
      "grep -rn '>' src",
      "command -v touch git",
      "bash -n <<'SCRIPT'\nprintf x > tracked.ts\nSCRIPT",
      "bash -o noexec -c 'printf x > tracked.ts'",
      "npm install",
      "npx some-plugin --fix",
      "curl -o file.tgz https://example.com/file.tgz",
      "python3 plugin_cli.py --write-something",
      "echo x > /tmp/notes.md",
      "cp README.md /tmp/copy.md",
      "cd /tmp && echo x > notes.md",
    ]) {
      expect(evaluateWriteGuard({ ...primaryBase, toolInput: { command } }), command).toBeNull();
    }
  });

  it("allows bash writes when the primary checkout is on another branch", () => {
    expect(
      evaluateWriteGuard({
        ...primaryBase,
        primaryBranch: "fix/typo",
        toolInput: { command: "echo x > README.md" },
      }),
    ).toBeNull();
  });

  it("fails closed for a detected write when the primary branch cannot be read", () => {
    expect(
      evaluateWriteGuard({
        ...primaryBase,
        primaryBranch: null,
        toolInput: { command: "touch README.md" },
      }),
    ).toEqual({ block: true, reason: UNKNOWN_PRIMARY_BRANCH_REASON });
    expect(
      evaluateWriteGuard({
        ...primaryBase,
        primaryBranch: null,
        toolInput: { command: "cat README.md" },
      }),
    ).toBeNull();
  });

  it("applies the same binding decisions to bash writes and reads", () => {
    const managedRoot = "/tmp/managed/workspace-1";
    const managedBase = {
      enabled: true,
      toolName: "bash",
      binding: managed(),
      cwd: managedRoot,
      protectedPaths: [managedRoot],
    };
    expect(
      evaluateWriteGuard({
        ...managedBase,
        hasLease: false,
        toolInput: { command: "echo x > notes.md" },
      })?.block,
    ).toBe(true);
    expect(
      evaluateWriteGuard({
        ...managedBase,
        hasLease: true,
        toolInput: { command: "echo x > notes.md" },
      }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...managedBase,
        hasLease: false,
        toolInput: { command: "cat notes.md" },
      }),
    ).toBeNull();
    const missingBase = {
      enabled: true,
      toolName: "bash",
      binding: {
        kind: "missing",
        workspace: workspaceRecord(),
        path: "/tmp/gone",
        reasons: [],
      } as SessionBinding,
      hasLease: false,
      cwd: "/tmp/gone",
      protectedPaths: ["/tmp/gone"],
    };
    expect(
      evaluateWriteGuard({ ...missingBase, toolInput: { command: "touch file.txt" } }),
    ).toBeNull();
    expect(evaluateWriteGuard({ ...missingBase, toolInput: { command: "ls" } })).toBeNull();
  });

  it("exempts bash writes whose targets are all gitignored on the principal branch", () => {
    expect(
      evaluateWriteGuard({
        ...primaryBase,
        toolInput: { command: "echo x > .pi/doc.md" },
        ignoredTargets: ["/repo/.pi/doc.md"],
      }),
    ).toBeNull();
    const mixed = evaluateWriteGuard({
      ...primaryBase,
      toolInput: { command: "echo x > .pi/doc.md && echo y > README.md" },
      ignoredTargets: ["/repo/.pi/doc.md"],
    });
    expect(mixed?.block).toBe(true);
  });
});

describe("primary-checkout claim in the write guard (T2)", () => {
  const otherHolder = () => ({ holderSessionId: "session-b", ownedByCurrentSession: false });
  const ownerHolder = () => ({ holderSessionId: "session-a", ownedByCurrentSession: true });
  const noHolder = () => ({ holderSessionId: null, ownedByCurrentSession: false });

  const primaryWrite = {
    enabled: true,
    toolName: "write",
    binding: { kind: "primary", primaryPath: "/repo" } as SessionBinding,
    hasLease: false,
    cwd: "/repo",
    toolInput: { path: "/repo/src.ts" },
  };

  it("preserves the old behavior exactly when no claim callback is supplied", () => {
    expect(
      evaluateWriteGuard({ ...primaryWrite, primaryBranch: "main", principalBranch: "main" }),
    ).toEqual({ block: true, reason: primaryCheckoutReason("main") });
    expect(
      evaluateWriteGuard({
        ...primaryWrite,
        primaryBranch: "fix/typo",
        principalBranch: "main",
      }),
    ).toBeNull();
  });

  it("blocks a non-principal primary write held by another session with the worktree-only refusal", () => {
    const resolvePrimaryClaim = vi.fn(otherHolder);
    const result = evaluateWriteGuard({
      ...primaryWrite,
      primaryBranch: "fix/typo",
      principalBranch: "main",
      resolvePrimaryClaim,
    });
    expect(result).toEqual({ block: true, reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON });
    expect(result?.reason).not.toContain("switch branches");
    expect(result?.reason).toContain("worktree");
    expect(PRIMARY_CLAIM_WORKTREE_ONLY_REASON.length).toBeLessThanOrEqual(160);
    expect(resolvePrimaryClaim).toHaveBeenCalledTimes(1);
  });

  it("replaces the principal-branch refusal with the worktree-only refusal for a non-owner", () => {
    const result = evaluateWriteGuard({
      ...primaryWrite,
      primaryBranch: "main",
      principalBranch: "main",
      resolvePrimaryClaim: otherHolder,
    });
    expect(result).toEqual({ block: true, reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON });
    expect(result?.reason).not.toContain("switch branches");
  });

  it("lets the owner write on a non-principal branch and keeps the principal refusal for the owner", () => {
    expect(
      evaluateWriteGuard({
        ...primaryWrite,
        primaryBranch: "fix/typo",
        principalBranch: "main",
        resolvePrimaryClaim: ownerHolder,
      }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...primaryWrite,
        primaryBranch: "main",
        principalBranch: "main",
        resolvePrimaryClaim: ownerHolder,
      }),
    ).toEqual({ block: true, reason: primaryCheckoutReason("main") });
  });

  it("preserves the old behavior when the claim resolver reports no holder or no claim context", () => {
    expect(
      evaluateWriteGuard({
        ...primaryWrite,
        primaryBranch: "fix/typo",
        principalBranch: "main",
        resolvePrimaryClaim: noHolder,
      }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...primaryWrite,
        primaryBranch: "main",
        principalBranch: "main",
        resolvePrimaryClaim: noHolder,
      }),
    ).toEqual({ block: true, reason: primaryCheckoutReason("main") });
    expect(
      evaluateWriteGuard({
        ...primaryWrite,
        primaryBranch: "fix/typo",
        principalBranch: "main",
        resolvePrimaryClaim: () => null,
      }),
    ).toBeNull();
  });

  it("does not resolve the claim for writes outside the repository or gitignored primary writes", () => {
    const outside = vi.fn(otherHolder);
    expect(
      evaluateWriteGuard({
        ...primaryWrite,
        primaryBranch: "fix/typo",
        principalBranch: "main",
        toolInput: { path: "/tmp/notes.md" },
        resolvePrimaryClaim: outside,
      }),
    ).toBeNull();
    expect(outside).not.toHaveBeenCalled();

    const ignored = vi.fn(otherHolder);
    expect(
      evaluateWriteGuard({
        ...primaryWrite,
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { path: "/repo/.pi/doc.md" },
        ignoredTargets: ["/repo/.pi/doc.md"],
        resolvePrimaryClaim: ignored,
      }),
    ).toBeNull();
    expect(ignored).not.toHaveBeenCalled();
  });

  const primaryBash = {
    enabled: true,
    toolName: "bash",
    binding: { kind: "primary", primaryPath: "/repo" } as SessionBinding,
    hasLease: false,
    cwd: "/repo",
    protectedPaths: ["/repo"],
  };

  it("blocks bash writes into a primary checkout owned by another session, even off the principal branch", () => {
    const resolvePrimaryClaim = vi.fn(otherHolder);
    const result = evaluateWriteGuard({
      ...primaryBash,
      primaryBranch: "fix/typo",
      principalBranch: "main",
      toolInput: { command: "echo x > README.md" },
      resolvePrimaryClaim,
    });
    expect(result).toEqual({ block: true, reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON });
    expect(resolvePrimaryClaim).toHaveBeenCalledTimes(1);
    expect(
      evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "fix/typo",
        principalBranch: "main",
        toolInput: { command: "echo x > README.md" },
        resolvePrimaryClaim: ownerHolder,
      }),
    ).toBeNull();
    expect(
      evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { command: "echo x > README.md" },
        resolvePrimaryClaim: ownerHolder,
      }),
    ).toEqual({ block: true, reason: primaryCheckoutReason("main") });
  });

  it("does not resolve the claim for read-only bash or writes outside the primary checkout", () => {
    const readOnly = vi.fn(otherHolder);
    expect(
      evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "fix/typo",
        principalBranch: "main",
        toolInput: { command: "git status && cat README.md" },
        resolvePrimaryClaim: readOnly,
      }),
    ).toBeNull();
    expect(readOnly).not.toHaveBeenCalled();

    const outside = vi.fn(otherHolder);
    expect(
      evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "fix/typo",
        principalBranch: "main",
        toolInput: { command: "echo x > /tmp/notes.md" },
        resolvePrimaryClaim: outside,
      }),
    ).toBeNull();
    expect(outside).not.toHaveBeenCalled();
  });

  it("blocks a non-owner branch switch with the worktree-only refusal and allows the owner's switch on main", () => {
    for (const command of [
      "git switch -c feat/x",
      "git switch feat/x",
      "git checkout -b feat/x",
      "git checkout -B feat/x",
      "git checkout --orphan feat/x",
      "git checkout feat/x",
    ]) {
      const result = evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { command },
        resolvePrimaryClaim: otherHolder,
      });
      expect(result, command).toEqual({
        block: true,
        reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON,
      });
      expect(
        evaluateWriteGuard({
          ...primaryBash,
          primaryBranch: "main",
          principalBranch: "main",
          toolInput: { command },
          resolvePrimaryClaim: ownerHolder,
        }),
        command,
      ).toBeNull();
    }
    // A forced switch is a write target today; the owner still gets through on main.
    expect(
      evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { command: "git switch -f feat/x" },
        resolvePrimaryClaim: ownerHolder,
      }),
    ).toBeNull();
    // Without a claim callback the old behavior stands: a plain switch is not a write target.
    expect(
      evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { command: "git switch -c feat/x" },
      }),
    ).toBeNull();
  });

  it("exempts gitignored bash writes on the principal branch without resolving the claim", () => {
    const resolvePrimaryClaim = vi.fn(otherHolder);
    expect(
      evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { command: "echo x > .pi/doc.md" },
        ignoredTargets: ["/repo/.pi/doc.md"],
        resolvePrimaryClaim,
      }),
    ).toBeNull();
    expect(resolvePrimaryClaim).not.toHaveBeenCalled();
  });

  it("peeks (without claiming) for a restore on the principal branch owned by another session", () => {
    const peekPrimaryClaim = vi.fn(otherHolder);
    const resolvePrimaryClaim = vi.fn(otherHolder);
    const result = evaluateWriteGuard({
      ...primaryBash,
      primaryBranch: "main",
      principalBranch: "main",
      toolInput: { command: "git checkout HEAD -- README.md" },
      resolvePrimaryClaim,
      peekPrimaryClaim,
    });
    expect(result).toEqual({ block: true, reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON });
    expect(result?.reason).not.toContain("switch branches");
    expect(peekPrimaryClaim).toHaveBeenCalledTimes(1);
    expect(resolvePrimaryClaim).not.toHaveBeenCalled();
  });

  it("keeps the principal refusal for a restore on the principal branch when the peek shows no other live owner", () => {
    for (const peekPrimaryClaim of [ownerHolder, noHolder, () => null]) {
      const resolvePrimaryClaim = vi.fn(otherHolder);
      const result = evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { command: "git checkout HEAD -- README.md" },
        resolvePrimaryClaim,
        peekPrimaryClaim,
      });
      expect(result).toEqual({ block: true, reason: primaryCheckoutReason("main") });
      expect(resolvePrimaryClaim).not.toHaveBeenCalled();
    }
    // Without a peek the pre-existing principal refusal stands and nothing is claimed.
    const resolvePrimaryClaim = vi.fn(otherHolder);
    expect(
      evaluateWriteGuard({
        ...primaryBash,
        primaryBranch: "main",
        principalBranch: "main",
        toolInput: { command: "git checkout HEAD -- README.md" },
        resolvePrimaryClaim,
      }),
    ).toEqual({ block: true, reason: primaryCheckoutReason("main") });
    expect(resolvePrimaryClaim).not.toHaveBeenCalled();
  });

  it("restores off the principal branch follow normal claiming instead of peeking", () => {
    const peekPrimaryClaim = vi.fn(otherHolder);
    const resolvePrimaryClaim = vi.fn(otherHolder);
    const result = evaluateWriteGuard({
      ...primaryBash,
      primaryBranch: "fix/typo",
      principalBranch: "main",
      toolInput: { command: "git checkout HEAD -- README.md" },
      resolvePrimaryClaim,
      peekPrimaryClaim,
    });
    expect(result).toEqual({ block: true, reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON });
    expect(peekPrimaryClaim).not.toHaveBeenCalled();
    expect(resolvePrimaryClaim).toHaveBeenCalledTimes(1);
  });
});

describe("bash branch-switch detection", () => {
  it("detects switches and branch creation, including through cd and git -C", () => {
    for (const command of [
      "git switch -c feat/x",
      "git switch -C feat/x",
      "git switch feat/x",
      "git switch -",
      "git checkout -b feat/x",
      "git checkout -B feat/x",
      "git checkout --orphan feat/x",
      "git checkout feat/x",
      "git checkout -f feat/x",
      "git -C /repo switch -c feat/x",
      "cd sub && git switch feat/x",
      "git switch -c feat/x && git status",
    ]) {
      expect(bashSwitchesBranch(command, "/repo"), command).toBe(true);
    }
    expect(bashBranchSwitchTargets("git -C /repo checkout -b feat/x", "/tmp")).toEqual(["/repo"]);
    expect(bashBranchSwitchTargets("cd sub && git switch feat/x", "/repo")).toEqual(["/repo/sub"]);
  });

  it("does not flag read-only git commands or file restores", () => {
    for (const command of [
      "git status",
      "git log --oneline -5",
      "git branch -a",
      "git restore README.md",
      "git checkout -- README.md",
      "git checkout .",
      "git checkout ./README.md",
      "echo git switch -c feat/x",
      "git switch --help",
    ]) {
      expect(bashSwitchesBranch(command, "/repo"), command).toBe(false);
    }
  });
});
