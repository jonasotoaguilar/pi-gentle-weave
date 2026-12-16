import { describe, expect, it } from "vitest";
import { defaultConfig } from "../../../lib/config.ts";
import { MANAGED_ROLES, resolvePolicy } from "../../../lib/roles/index.ts";

describe("role policy", () => {
  it("manages only worker", () => {
    expect([...MANAGED_ROLES]).toEqual(["worker"]);
  });

  it("isolates a worker and leaves verify untouched", () => {
    expect(resolvePolicy("worker", defaultConfig)).toBe("isolated_write");
    expect(resolvePolicy("verify", defaultConfig)).toBe("untouched");
  });

  it("leaves every other role exactly as the model wrote it", () => {
    expect(resolvePolicy("explore", defaultConfig)).toBe("untouched");
    expect(resolvePolicy("unknown", defaultConfig)).toBe("untouched");
  });

  it("never lets strict mode make an unmanaged role managed", () => {
    const strict = { ...defaultConfig, strict: true };
    const lenient = { ...defaultConfig, strict: false };

    expect(resolvePolicy("verify", strict)).toBe("untouched");
    expect(resolvePolicy("verify", lenient)).toBe("untouched");
    expect(resolvePolicy("explore", strict)).toBe("untouched");
    expect(resolvePolicy("explore", lenient)).toBe("untouched");
    expect(resolvePolicy("unknown", strict)).toBe("untouched");
    expect(resolvePolicy("unknown", lenient)).toBe("untouched");
  });

  it("keeps the configured policy of a managed role and ignores verify policies", () => {
    const configured = {
      ...defaultConfig,
      rolePolicies: {
        ...defaultConfig.rolePolicies,
        worker: "blocked" as const,
        verify: "isolated_write" as const,
      },
    };

    expect(resolvePolicy("worker", configured)).toBe("blocked");
    expect(resolvePolicy("verify", configured)).toBe("untouched");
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
        verify: "blocked" as const,
        explore: "isolated_write" as const,
        unknown: "blocked" as const,
      },
    };

    expect(resolvePolicy("verify", configured)).toBe("untouched");
    expect(resolvePolicy("explore", configured)).toBe("untouched");
    expect(resolvePolicy("unknown", configured)).toBe("untouched");
  });
});
