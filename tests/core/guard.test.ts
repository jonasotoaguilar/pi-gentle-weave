import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateWriteGuard } from "../../lib/guard.ts";
import type { SessionBinding } from "../../lib/runtime.ts";
import { workspaceRecord } from "../pi/fake.ts";

const bindings: ReadonlyArray<{ name: string; binding: SessionBinding; hasLease: boolean }> = [
  { name: "primary", binding: { kind: "primary", primaryPath: "/repo" }, hasLease: false },
  {
    name: "managed with lease",
    binding: { kind: "managed", workspace: workspaceRecord() },
    hasLease: true,
  },
  {
    name: "managed without lease",
    binding: { kind: "managed", workspace: workspaceRecord() },
    hasLease: false,
  },
  {
    name: "missing",
    binding: { kind: "missing", workspace: workspaceRecord(), path: "/tmp/gone", reasons: [] },
    hasLease: false,
  },
  { name: "unmanaged", binding: { kind: "unmanaged", path: "/elsewhere" }, hasLease: false },
  {
    name: "unavailable",
    binding: { kind: "unavailable", reason: "not a git repository" },
    hasLease: false,
  },
];

describe("evaluateWriteGuard decision matrix (decisions unchanged by the message rework)", () => {
  it("blocks write-capable tools only in primary, missing and managed-without-lease bindings", () => {
    for (const { name, binding, hasLease } of bindings) {
      const result = evaluateWriteGuard({ enabled: true, toolName: "write", binding, hasLease });
      const blocked = name === "primary" || name === "missing" || name === "managed without lease";
      expect(result?.block ?? null, name).toBe(blocked ? true : null);
    }
  });

  it("allows writes whose targets resolve outside the repository roots, and blocks symlink escapes", async () => {
    const root = await mkdtemp(join(tmpdir(), "guard-scope-"));
    try {
      const repo = join(root, "repo");
      const outside = join(root, "outside");
      await mkdir(repo);
      await mkdir(outside);
      await symlink(repo, join(outside, "escape"));
      const base = {
        enabled: true,
        toolName: "write",
        binding: { kind: "primary", primaryPath: repo } as SessionBinding,
        hasLease: false,
        primaryBranch: "main",
        principalBranch: "main",
        cwd: repo,
        protectedPaths: [repo],
      };
      // Foreign paths: not the guard's business.
      expect(evaluateWriteGuard({ ...base, toolInput: { path: "/tmp/notes.md" } })).toBeNull();
      expect(
        evaluateWriteGuard({ ...base, toolInput: { path: join(outside, "notes.md") } }),
      ).toBeNull();
      expect(
        evaluateWriteGuard({ ...base, toolInput: { path: "../outside/notes.md" } }),
      ).toBeNull();
      // Inside the primary checkout or through a symlink into it: blocked as before.
      expect(
        evaluateWriteGuard({ ...base, toolInput: { path: join(repo, "src.ts") } })?.block,
      ).toBe(true);
      expect(
        evaluateWriteGuard({ ...base, toolInput: { path: join(outside, "escape", "src.ts") } })
          ?.block,
      ).toBe(true);
      // Bash writes use the same scope: foreign paths pass, inside and symlink escapes block.
      expect(
        evaluateWriteGuard({
          ...base,
          toolName: "bash",
          toolInput: { command: "echo x > src.ts" },
        })?.block,
      ).toBe(true);
      expect(
        evaluateWriteGuard({
          ...base,
          toolName: "bash",
          toolInput: { command: `echo x > ${join(outside, "escape", "src.ts")}` },
        })?.block,
      ).toBe(true);
      expect(
        evaluateWriteGuard({
          ...base,
          toolName: "bash",
          toolInput: { command: `echo x > ${join(outside, "notes.md")}` },
        }),
      ).toBeNull();
      // Any protected target blocks; unknown targets fail closed.
      expect(
        evaluateWriteGuard({
          ...base,
          toolInput: { paths: [join(outside, "a.md"), join(repo, "b.ts")] },
        })?.block,
      ).toBe(true);
      expect(evaluateWriteGuard({ ...base, toolInput: { patch: "--- a\n+++ b\n" } })?.block).toBe(
        true,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("for a primary binding, protects only the primary checkout, not other worktrees in protectedPaths", async () => {
    const root = await mkdtemp(join(tmpdir(), "guard-primary-only-"));
    try {
      const repo = join(root, "repo");
      const worktree = join(root, ".pi-worktrees", "project", "feature");
      await mkdir(repo);
      await mkdir(worktree, { recursive: true });
      const base = {
        enabled: true,
        binding: { kind: "primary", primaryPath: repo } as SessionBinding,
        hasLease: false,
        primaryBranch: "main",
        principalBranch: "main",
        cwd: repo,
        protectedPaths: [repo, worktree],
      };
      // Writes (write tool and bash) inside the registered ODD worktree pass on main.
      expect(
        evaluateWriteGuard({
          ...base,
          toolName: "write",
          toolInput: { path: join(worktree, "src.ts") },
        }),
      ).toBeNull();
      expect(
        evaluateWriteGuard({
          ...base,
          toolName: "bash",
          toolInput: { command: `echo x > ${join(worktree, "src.ts")}` },
        }),
      ).toBeNull();
      // The same calls inside the primary checkout itself stay blocked on main.
      expect(
        evaluateWriteGuard({
          ...base,
          toolName: "write",
          toolInput: { path: join(repo, "src.ts") },
        })?.block,
      ).toBe(true);
      expect(
        evaluateWriteGuard({
          ...base,
          toolName: "bash",
          toolInput: { command: "echo x > src.ts" },
        })?.block,
      ).toBe(true);
      // A primary checkout on another branch allows writes there as before.
      expect(
        evaluateWriteGuard({
          ...base,
          primaryBranch: "fix/typo",
          toolName: "write",
          toolInput: { path: join(repo, "src.ts") },
        }),
      ).toBeNull();
      expect(
        evaluateWriteGuard({
          ...base,
          primaryBranch: "fix/typo",
          toolName: "bash",
          toolInput: { command: "echo x > src.ts" },
        }),
      ).toBeNull();
      // Unreadable targets still fail closed for a primary binding on main.
      expect(
        evaluateWriteGuard({ ...base, toolName: "write", toolInput: { patch: "raw" } })?.block,
      ).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("allows read-only tools and bash under every binding", () => {
    // bash stays out of the guard's write list on purpose: the parent plugin's
    // bash protection belongs to the ODD route / adoption by effect, not here.
    for (const { binding, hasLease } of bindings) {
      for (const toolName of ["read", "bash"]) {
        expect(evaluateWriteGuard({ enabled: true, toolName, binding, hasLease })).toBeNull();
      }
    }
  });
});
