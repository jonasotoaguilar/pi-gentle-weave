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
