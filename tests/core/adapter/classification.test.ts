import { describe, expect, it } from "vitest";
import { createGentleShellAdapter, resolveAgent } from "../../../lib/adapter/index.ts";
import { SHELL_TOOLS } from "./helpers.ts";

const adapter = createGentleShellAdapter();
adapter.discover(SHELL_TOOLS);

describe("gentle shell role classification", () => {
  it("classifies every declared agent role", () => {
    expect(adapter.classify({ agent: "worker" })).toBe("worker");
    expect(adapter.classify({ agent: "verify" })).toBe("verify");
    expect(adapter.classify({ agent: "explore" })).toBe("explore");
  });

  it("classifies worker-containing names unless declared metadata names another role", () => {
    // Declared role wins over the display name.
    expect(adapter.classify({ agent: "worker-verify-helper" })).toBe("explore");
    // An undeclared agent whose name contains worker is a worker; other names stay unknown.
    expect(adapter.classify({ agent: "verify-impl-worker" })).toBe("worker");
    expect(adapter.classify({ agent: "frontend-worker" })).toBe("worker");
    expect(adapter.classify({ agent: "helper" })).toBe("unknown");
    expect(adapter.classify({ agent: "writer-of-verify-tasks" })).toBe("unknown");
  });

  it("reads declared capabilities instead of inferring them from the name", () => {
    expect(adapter.capabilitiesFor({ agent: "helper" })).toEqual({ write: true });
    expect(adapter.capabilitiesFor({ agent: "explore" })).toEqual({ readOnlyEnforced: true });
    expect(adapter.capabilitiesFor({ agent: "worker" })).toEqual({});
  });

  it("classifies an inline agent descriptor", () => {
    expect(adapter.classify({ agent: { name: "audit", role: "verify" } })).toBe("verify");
    expect(
      adapter.capabilitiesFor({
        agent: { role: "explore", capabilities: { readOnlyEnforced: true } },
      }),
    ).toEqual({ readOnlyEnforced: true });
  });

  it("requires an explicit capability mapping for undeclared role tokens", () => {
    expect(adapter.classify({ agent: "audit" })).toBe("unknown");
    expect(adapter.classify({ agent: "audit", capabilityMap: { audit: "verify" } })).toBe("verify");
    expect(adapter.classify({ agent: "notify", agents: { notify: { role: "worker" } } })).toBe(
      "worker",
    );
  });

  it("returns unknown for absent or unusable metadata", () => {
    expect(adapter.classify({})).toBe("unknown");
    expect(adapter.classify({ agent: 42 })).toBe("unknown");
    expect(adapter.classify({ agent: "  " })).toBe("unknown");
    expect(resolveAgent({ agent: { role: "" } }).role).toBe("unknown");
  });

  it("keeps discovery metadata out of a foreign adapter instance until it discovers", () => {
    const fresh = createGentleShellAdapter();
    expect(fresh.discovery.present).toBe(false);
    expect(fresh.classify({ agent: "worker" })).toBe("worker");
    expect(fresh.classify({ agent: "worker-verify-helper" })).toBe("worker");
  });
});
