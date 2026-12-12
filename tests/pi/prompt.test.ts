import { describe, expect, it } from "vitest";
import { ORCHESTRATOR_BLOCK } from "../../src/core/prompt/index.ts";
import { orchestratorInjection } from "../../src/pi/prompt.ts";
import { createStubAdapter, testConfig, workspaceRecord } from "./fake.ts";

const ANCHOR =
  "Parallel writers only with disjoint Allowed edit surfaces (runtime-enforced) or isolated worktrees.";
const basePrompt = `# System\n\n## Safety\n\n- Read the task first.\n${ANCHOR}\n- Never edit upstream rules.\n\n## Tools\n\nUse tools.`;

function input(overrides: Partial<Parameters<typeof orchestratorInjection>[0]> = {}) {
  return {
    enabled: true,
    config: testConfig(),
    adapter: createStubAdapter(),
    binding: { kind: "managed" as const, workspace: workspaceRecord() },
    systemPrompt: basePrompt,
    ...overrides,
  };
}

describe("orchestratorInjection", () => {
  it("inserts the stable block after the validated parallel-writers anchor", () => {
    const injected = orchestratorInjection(input());
    expect(injected).not.toBeNull();
    expect(injected).toContain(ORCHESTRATOR_BLOCK);
    const anchorIndex = injected?.indexOf(ANCHOR) ?? -1;
    const blockIndex = injected?.indexOf(ORCHESTRATOR_BLOCK) ?? -1;
    expect(anchorIndex).toBeGreaterThanOrEqual(0);
    expect(blockIndex).toBeGreaterThan(anchorIndex);
  });

  it("preserves every original instruction", () => {
    const injected = orchestratorInjection(input()) ?? "";
    for (const line of basePrompt.split("\n")) {
      expect(injected).toContain(line);
    }
  });

  it("is idempotent: a second composition is a no-op", () => {
    const once = orchestratorInjection(input());
    expect(once).not.toBeNull();
    expect(orchestratorInjection(input({ systemPrompt: once ?? "" }))).toBeNull();
  });

  it("does not inject when the adapter is inactive", () => {
    expect(
      orchestratorInjection(input({ adapter: createStubAdapter({ present: false, tools: [] }) })),
    ).toBeNull();
  });

  it("does not inject when the adapter cannot prove isolation", () => {
    const adapter = createStubAdapter({
      capabilities: {
        toolCallMutation: "unsupported",
        backgroundMode: "unsupported",
        nestedDelegation: "unsupported",
        continuation: "unsupported",
        batchLaunch: "unsupported",
        completionHook: "unsupported",
      },
    });
    expect(orchestratorInjection(input({ adapter }))).toBeNull();
  });

  it("does not advertise isolation without the writer lease", () => {
    expect(orchestratorInjection(input({ hasLease: false }))).toBeNull();
  });

  it("does not inject in the primary checkout or when disabled", () => {
    expect(
      orchestratorInjection(input({ binding: { kind: "primary", primaryPath: "/repo" } })),
    ).toBeNull();
    expect(orchestratorInjection(input({ enabled: false }))).toBeNull();
  });
});
