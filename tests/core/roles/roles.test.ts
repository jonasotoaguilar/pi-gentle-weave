import { describe, expect, it } from "vitest";
import { defaultConfig } from "../../../src/core/config.ts";
import { classifyRole, resolvePolicy } from "../../../src/core/roles/index.ts";

describe("classifyRole", () => {
  it("matches adapter-declared roles exactly", () => {
    expect(classifyRole({ role: "worker" })).toBe("worker");
    expect(classifyRole({ role: "verify" })).toBe("verify");
    expect(classifyRole({ role: "explore" })).toBe("explore");
    expect(classifyRole({ role: " worker " })).toBe("worker");
  });

  it("returns unknown when no role metadata is declared", () => {
    expect(classifyRole({})).toBe("unknown");
    expect(classifyRole({ role: "" })).toBe("unknown");
  });

  it("does not classify by name substring", () => {
    expect(classifyRole({ role: "safe-writer" })).toBe("unknown");
    expect(classifyRole({ role: "verifier" })).toBe("unknown");
    expect(classifyRole({ role: "explorer" })).toBe("unknown");
    expect(classifyRole({ role: "worker-2" })).toBe("unknown");
  });

  it("does not infer a declared role from capabilities", () => {
    expect(classifyRole({ role: "safe-writer", capabilities: { write: true } })).toBe("unknown");
  });

  it("requires an explicit capability mapping for undeclared roles", () => {
    expect(classifyRole({ role: "gap-filler" }, { "gap-filler": "worker" })).toBe("worker");
    expect(classifyRole({ role: "gap-filler" }, { "gap-filler": "verify" })).toBe("verify");
    expect(
      classifyRole(
        { role: "gap-filler", capabilities: { write: true } },
        { "gap-filler": "verify" },
      ),
    ).toBe("verify");
    expect(classifyRole({ role: "gap-filler" }, { other: "worker" })).toBe("unknown");
  });

  it("is case-sensitive because the adapter declares exact role tokens", () => {
    expect(classifyRole({ role: "Worker" })).toBe("unknown");
  });
});

describe("resolvePolicy", () => {
  it("returns the configured policy for declared roles without capabilities", () => {
    expect(resolvePolicy("worker", {}, defaultConfig)).toBe("isolated_write");
    expect(resolvePolicy("verify", {}, defaultConfig)).toBe("isolated_verify");
    expect(resolvePolicy("unknown", {}, defaultConfig)).toBe("blocked");
  });

  it("forces isolation for any write capability, overriding configuration", () => {
    const configured = {
      ...defaultConfig,
      rolePolicies: { ...defaultConfig.rolePolicies, worker: "parent_readonly" as const },
    };
    expect(resolvePolicy("worker", { write: true }, configured)).toBe("isolated_write");
    expect(resolvePolicy("unknown", { write: true }, defaultConfig)).toBe("blocked");
  });

  it("forces isolation for test-side-effect capability", () => {
    const configured = {
      ...defaultConfig,
      rolePolicies: { ...defaultConfig.rolePolicies, verify: "parent_readonly" as const },
    };
    expect(resolvePolicy("verify", { testSideEffects: true }, configured)).toBe("isolated_verify");
    expect(resolvePolicy("worker", { testSideEffects: true }, defaultConfig)).toBe(
      "isolated_write",
    );
  });

  it("blocks unknown roles with write capability only in strict mode", () => {
    const lenient = { ...defaultConfig, strict: false };
    expect(resolvePolicy("unknown", { write: true }, defaultConfig)).toBe("blocked");
    expect(resolvePolicy("unknown", { write: true }, lenient)).toBe("isolated_write");
    expect(resolvePolicy("unknown", { testSideEffects: true }, lenient)).toBe("isolated_write");
  });

  it("requires explorer read-only enforcement, isolating otherwise", () => {
    expect(resolvePolicy("explore", { readOnlyEnforced: true }, defaultConfig)).toBe(
      "parent_readonly",
    );
    expect(resolvePolicy("explore", {}, defaultConfig)).toBe("isolated_write");
    expect(resolvePolicy("explore", { readOnlyEnforced: false }, defaultConfig)).toBe(
      "isolated_write",
    );
  });

  it("isolates an explorer that carries write capability", () => {
    expect(resolvePolicy("explore", { readOnlyEnforced: true, write: true }, defaultConfig)).toBe(
      "isolated_write",
    );
  });

  it("honours explicit capability-mapped roles", () => {
    expect(resolvePolicy("worker", { write: true }, defaultConfig)).toBe("isolated_write");
    expect(resolvePolicy("verify", { readOnlyEnforced: true }, defaultConfig)).toBe(
      "isolated_verify",
    );
  });
});
