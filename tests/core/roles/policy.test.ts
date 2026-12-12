import { describe, expect, it } from "vitest";
import { defaultConfig } from "../../../src/core/config.ts";
import { MANAGED_ROLES, resolvePolicy } from "../../../src/core/roles/index.ts";

describe("role policy", () => {
  it("manages only worker and verify", () => {
    expect([...MANAGED_ROLES]).toEqual(["worker", "verify"]);
  });

  it("isolates a worker and gives a verifier its own workspace", () => {
    expect(resolvePolicy("worker", defaultConfig)).toBe("isolated_write");
    expect(resolvePolicy("verify", defaultConfig)).toBe("isolated_verify");
  });

  it("leaves every other role exactly as the model wrote it", () => {
    expect(resolvePolicy("explore", defaultConfig)).toBe("untouched");
    expect(resolvePolicy("unknown", defaultConfig)).toBe("untouched");
  });

  it("never lets strict mode make an unmanaged role managed", () => {
    const strict = { ...defaultConfig, strict: true };
    const lenient = { ...defaultConfig, strict: false };

    expect(resolvePolicy("explore", strict)).toBe("untouched");
    expect(resolvePolicy("explore", lenient)).toBe("untouched");
    expect(resolvePolicy("unknown", strict)).toBe("untouched");
    expect(resolvePolicy("unknown", lenient)).toBe("untouched");
  });

  it("keeps the configured policy of a managed role", () => {
    const configured = {
      ...defaultConfig,
      rolePolicies: {
        ...defaultConfig.rolePolicies,
        worker: "blocked" as const,
        verify: "isolated_write" as const,
      },
    };

    expect(resolvePolicy("worker", configured)).toBe("blocked");
    expect(resolvePolicy("verify", configured)).toBe("isolated_write");
  });

  it("lets a managed role be left untouched when the configuration says so", () => {
    const configured = {
      ...defaultConfig,
      rolePolicies: { ...defaultConfig.rolePolicies, worker: "untouched" as const },
    };

    expect(resolvePolicy("worker", configured)).toBe("untouched");
  });

  it("ignores a configured policy for a role it does not manage", () => {
    const configured = {
      ...defaultConfig,
      rolePolicies: {
        ...defaultConfig.rolePolicies,
        explore: "isolated_write" as const,
        unknown: "blocked" as const,
      },
    };

    expect(resolvePolicy("explore", configured)).toBe("untouched");
    expect(resolvePolicy("unknown", configured)).toBe("untouched");
  });
});
