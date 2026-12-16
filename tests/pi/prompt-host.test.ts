import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { ORCHESTRATOR_BLOCK, ORCHESTRATOR_DEGRADED_BLOCK } from "../../lib/prompt/blocks.ts";
import { orchestratorInjection } from "../../lib/prompt-host.ts";
import type { LifecycleFixture } from "../core/lifecycle/helpers.ts";
import { setupLifecycle } from "../core/lifecycle/helpers.ts";
import {
  createFakeContext,
  createFakePi,
  createStubAdapter,
  testConfig,
  workspaceRecord,
} from "./fake.ts";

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

describe("orchestratorInjection (I12)", () => {
  it("injects the ODD-first section additively, preserving every original line", () => {
    const injected = orchestratorInjection(input());
    expect(injected).not.toBeNull();
    expect(injected).toContain(ORCHESTRATOR_BLOCK);
    for (const line of basePrompt.split("\n")) {
      expect(injected).toContain(line);
    }
  });

  it("is idempotent: applying the full injection twice changes nothing the second time", () => {
    const once = orchestratorInjection(input());
    expect(once).not.toBeNull();
    expect(orchestratorInjection(input({ systemPrompt: once ?? "" }))).toBeNull();
  });

  it("injects the shortened degraded section when Gentle Shell is unavailable, even without the adapter", () => {
    const injected = orchestratorInjection(
      input({
        degraded: true,
        adapter: createStubAdapter({ present: false, tools: [] }),
        hasLease: false,
      }),
    );
    expect(injected).not.toBeNull();
    expect(injected).toContain(ORCHESTRATOR_DEGRADED_BLOCK);
    expect(injected).not.toContain(ORCHESTRATOR_BLOCK);
    expect(injected).toMatch(/writes are unavailable/i);
    expect(injected).toMatch(/unavailable this session/i);
    expect(injected?.startsWith(basePrompt)).toBe(true);
    const full = orchestratorInjection(input()) ?? "";
    expect((injected ?? "").length).toBeLessThan(full.length);
  });

  it("is idempotent in degraded mode and never stacks the two sections", () => {
    const degradedOnce = orchestratorInjection(input({ degraded: true }));
    expect(degradedOnce).not.toBeNull();
    expect(
      orchestratorInjection(input({ degraded: true, systemPrompt: degradedOnce ?? "" })),
    ).toBeNull();
    expect(orchestratorInjection(input({ systemPrompt: degradedOnce ?? "" }))).toBeNull();

    const fullOnce = orchestratorInjection(input());
    expect(fullOnce).not.toBeNull();
    expect(
      orchestratorInjection(input({ degraded: true, systemPrompt: fullOnce ?? "" })),
    ).toBeNull();
  });

  it("still respects enabled, config and binding in degraded mode", () => {
    const absent = createStubAdapter({ present: false, tools: [] });
    expect(
      orchestratorInjection(input({ degraded: true, adapter: absent, enabled: false })),
    ).toBeNull();
    expect(
      orchestratorInjection(
        input({
          degraded: true,
          adapter: absent,
          config: testConfig({ enabled: false }),
        }),
      ),
    ).toBeNull();
    expect(
      orchestratorInjection(
        input({
          degraded: true,
          adapter: absent,
          binding: { kind: "primary", primaryPath: "/repo" },
        }),
      ),
    ).toBeNull();
  });

  it("keeps the non-degraded guards: lease, adapter presence and proven isolation", () => {
    expect(orchestratorInjection(input({ hasLease: false }))).toBeNull();
    expect(
      orchestratorInjection(input({ adapter: createStubAdapter({ present: false, tools: [] }) })),
    ).toBeNull();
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
});

describe("before_agent_start degraded wiring", () => {
  let fixture: LifecycleFixture;
  let installed: InstalledExtension | null = null;

  beforeEach(async () => {
    fixture = await setupLifecycle();
  });

  afterEach(async () => {
    if (installed !== null) {
      await installed.close();
      installed = null;
    }
    await fixture.cleanup();
  });

  it("delivers the shortened section to a managed session in a degraded (no Gentle Shell) host", async () => {
    const record = await createRootWorkspace(fixture.context());
    const pi = createFakePi();
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const host = pi as unknown as Record<string, unknown>;
    host.appendEntry = undefined;
    host.registerTool = undefined;
    pi.getAllTools = () => {
      throw new Error("no tool inventory");
    };
    const ctx = createFakeContext({ cwd: record.path, recordedCwd: record.path });

    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    expect(installed.state()?.requirements?.degraded).toBe(true);
    expect(installed.state()?.binding.kind).toBe("managed");

    const result = (await pi.fire(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", systemPrompt: basePrompt },
      ctx,
    )) as { systemPrompt?: string } | undefined;
    expect(result?.systemPrompt).toContain(ORCHESTRATOR_DEGRADED_BLOCK);
    expect(result?.systemPrompt).not.toContain(ORCHESTRATOR_BLOCK);
    expect(result?.systemPrompt?.startsWith(basePrompt)).toBe(true);
  });
});
