import { describe, expect, it } from "vitest";
import { classifyRole } from "../../../src/core/roles/index.ts";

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
