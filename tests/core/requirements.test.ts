import { describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../../lib/config.ts";
import { checkRequirements, probeGentleShell } from "../../lib/requirements.ts";

function hostWithGentleShell() {
  return {
    appendEntry: vi.fn(),
    registerTool: vi.fn(),
    getAllTools: vi.fn(() => [
      {
        name: "subagent_run",
        parameters: { type: "object", properties: { agent: {}, task: {} } },
      },
      { name: "subagent_continue", parameters: { type: "object", properties: {} } },
    ]),
  };
}

describe("probeGentleShell", () => {
  it("passes a host that exposes the Gentle Shell surfaces, without writing or registering", () => {
    const host = hostWithGentleShell();
    const result = probeGentleShell(host);
    expect(result).toEqual({ available: true, missing: [], degraded: false });
    // Read-only: the inventory is read, but nothing is registered, appended or invoked.
    expect(host.getAllTools).toHaveBeenCalledTimes(1);
    expect(host.appendEntry).not.toHaveBeenCalled();
    expect(host.registerTool).not.toHaveBeenCalled();
  });

  it("reports a host without the surfaces as unavailable and names each missing surface", () => {
    const result = probeGentleShell({});
    expect(result.available).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.missing).toHaveLength(3);
    expect(result.missing.join(" ")).toContain("appendEntry");
    expect(result.missing.join(" ")).toContain("getAllTools");
    expect(result.missing.join(" ")).toContain("registerTool");
    // Each name says why the surface is needed, not just what it is called.
    expect(result.missing.join(" ")).toContain("session-worktree");
    expect(result.missing.join(" ")).toContain("delegation");
    expect(result.missing.join(" ")).toContain("workspace_reconcile");
  });

  it("names only the surfaces a partial host is missing", () => {
    const result = probeGentleShell({ appendEntry: vi.fn() });
    expect(result.available).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.missing.join(" ")).not.toContain("appendEntry");
    expect(result.missing.join(" ")).toContain("getAllTools");
    expect(result.missing.join(" ")).toContain("registerTool");
  });

  it("treats a non-array tool inventory as a missing getAllTools surface", () => {
    const host = {
      appendEntry: vi.fn(),
      registerTool: vi.fn(),
      getAllTools: vi.fn(() => undefined),
    };
    const result = probeGentleShell(host);
    expect(result.available).toBe(false);
    expect(result.missing.join(" ")).toContain("getAllTools");
  });

  it("never throws for a throwing host; the throwing surface is reported missing", () => {
    const host = {
      appendEntry: vi.fn(),
      registerTool: vi.fn(),
      getAllTools: vi.fn(() => {
        throw new Error("inventory exploded");
      }),
    };
    let result: ReturnType<typeof probeGentleShell> | undefined;
    expect(() => {
      result = probeGentleShell(host);
    }).not.toThrow();
    expect(result?.available).toBe(false);
    expect(result?.degraded).toBe(true);
    expect(result?.missing.join(" ")).toContain("getAllTools");
    expect(result?.missing.join(" ")).not.toContain("appendEntry");
    expect(result?.missing.join(" ")).not.toContain("registerTool");
  });

  it("never throws when a surface accessor itself throws", () => {
    const host: Record<string, unknown> = {};
    Object.defineProperty(host, "appendEntry", {
      get() {
        throw new Error("nope");
      },
    });
    host.registerTool = vi.fn();
    host.getAllTools = vi.fn(() => []);
    let result: ReturnType<typeof probeGentleShell> | undefined;
    expect(() => {
      result = probeGentleShell(host);
    }).not.toThrow();
    expect(result?.available).toBe(false);
    expect(result?.missing.join(" ")).toContain("appendEntry");
  });

  it("never throws for a null host", () => {
    let result: ReturnType<typeof probeGentleShell> | undefined;
    expect(() => {
      result = probeGentleShell(null as unknown as Record<string, unknown>);
    }).not.toThrow();
    expect(result?.available).toBe(false);
    expect(result?.missing).toHaveLength(3);
  });
});

describe("checkRequirements", () => {
  it("probes nothing when the plugin is disabled", () => {
    const host = hostWithGentleShell();
    const result = checkRequirements({
      host,
      config: { ...defaultConfig, enabled: false },
    });
    expect(host.getAllTools).not.toHaveBeenCalled();
    expect(result).toEqual({ available: true, missing: [], degraded: false });
  });

  it("is degraded when an enabled plugin has no Gentle Shell surfaces", () => {
    const result = checkRequirements({ host: {}, config: defaultConfig });
    expect(result.available).toBe(false);
    expect(result.degraded).toBe(true);
    expect(result.missing.length).toBeGreaterThan(0);
  });

  it("is not degraded when an enabled plugin probes a host with Gentle Shell", () => {
    const result = checkRequirements({ host: hostWithGentleShell(), config: defaultConfig });
    expect(result).toEqual({ available: true, missing: [], degraded: false });
  });
});
