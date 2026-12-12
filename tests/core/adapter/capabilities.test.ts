import { describe, expect, it } from "vitest";
import {
  advertiseIsolation,
  createGentleShellAdapter,
  GENTLE_SHELL_TARGETS,
  undiscoveredCapabilities,
  unsupportedWriteCapablePaths,
} from "../../../src/core/adapter/index.ts";
import { SHELL_TOOLS } from "./helpers.ts";

describe("capability discovery", () => {
  it("derives supported surfaces from the installed launch schema", () => {
    const adapter = createGentleShellAdapter();
    const discovered = adapter.discover(SHELL_TOOLS);

    expect(discovered.present).toBe(true);
    expect(discovered.capabilities).toEqual({
      toolCallMutation: "supported",
      backgroundMode: "supported",
      nestedDelegation: "supported",
      continuation: "supported",
      batchLaunch: "supported",
      // No supported pre-delivery hook exists: integration state travels separately.
      completionHook: "unsupported",
    });
    expect(discovered.tools.map((tool) => tool.name)).toEqual([
      "subagent_run",
      "subagent_continue",
    ]);
    expect(discovered.tools[0]?.workspaceField).toBe("workspace_root");
    expect(discovered.tools[1]?.workspaceField).toBeNull();
    expect(advertiseIsolation(discovered.capabilities)).toBe(true);
  });

  it("declares the unpatchable surface unsupported instead of advertising isolation", () => {
    const adapter = createGentleShellAdapter();
    const discovered = adapter.discover([
      { name: "subagent_run", parameters: ["agent", "task", "mode", "repository_root"] },
    ]);

    expect(discovered.capabilities.toolCallMutation).toBe("unsupported");
    expect(discovered.capabilities.batchLaunch).toBe("unsupported");
    expect(discovered.capabilities.nestedDelegation).toBe("unsupported");
    expect(advertiseIsolation(discovered.capabilities)).toBe(false);
    const ids = unsupportedWriteCapablePaths(discovered).map((path) => path.id);
    expect(ids).toContain("subagent_run.workspace_root");
    expect(ids).toContain("subagent_run.repository_root");
  });

  it("lists the unsupported write-capable paths of an undiscovered adapter", () => {
    const discovered = {
      present: false,
      capabilities: undiscoveredCapabilities(),
      tools: [],
      agents: {},
    };
    const ids = unsupportedWriteCapablePaths(discovered).map((path) => path.id);

    expect(ids).toContain("subagent_run");
    expect(ids).toContain("subagent_run.workspace_root");
    expect(ids).toContain("subagent_run.repository_root");
    expect(ids).toContain("subagent_continue");
    expect(unsupportedWriteCapablePaths(discovered)[0]?.reason).toMatch(/not discovered/);
    expect(advertiseIsolation(discovered.capabilities)).toBe(false);
  });

  it("never advertises isolation when one interception path is unsupported", () => {
    const capabilities = {
      toolCallMutation: "supported",
      backgroundMode: "supported",
      nestedDelegation: "unsupported",
      continuation: "supported",
      batchLaunch: "supported",
      completionHook: "unsupported",
    } as const;

    expect(advertiseIsolation({ ...capabilities })).toBe(false);
    expect(advertiseIsolation({ ...capabilities, nestedDelegation: "supported" })).toBe(true);
  });

  it("is unsupported before any discovery", () => {
    const adapter = createGentleShellAdapter();
    expect(adapter.discovery.present).toBe(false);
    expect(adapter.discovery.capabilities.completionHook).toBe("unsupported");
    expect(advertiseIsolation(adapter.discovery.capabilities)).toBe(false);
  });
});

describe("investigation targets", () => {
  it("pins the validated Pi and Gentle Shell versions", () => {
    expect(GENTLE_SHELL_TARGETS.pi).toBe("1.10.0");
    expect(GENTLE_SHELL_TARGETS.gentleShell).toBe("5.3.0");
  });

  it("records every investigated surface", () => {
    const targets = GENTLE_SHELL_TARGETS.surfaces.map((surface) => surface.target);

    expect(targets).toEqual([
      "subagent_run",
      "subagent_continue",
      "workspace_root",
      "writer surface registry",
      "synchronous task results",
      "background result messages",
    ]);
    expect(GENTLE_SHELL_TARGETS.surfaces[0]?.use).toBe("intercepted");
    expect(GENTLE_SHELL_TARGETS.surfaces[2]?.use).toBe("intercepted");
  });
});
