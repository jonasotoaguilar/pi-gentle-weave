import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DelegationAdapter } from "../../lib/adapter/index.ts";
import { INACTIVE_ADAPTER_REASON, interceptDelegation } from "../../lib/delegation.ts";
import { UNKNOWN_PRIMARY_BRANCH_REASON } from "../../lib/guard.ts";
import { openRegistry, type Registry } from "../../lib/registry/index.ts";
import type { SessionBinding } from "../../lib/runtime.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { createStubAdapter, runtimeState, testConfig } from "./fake.ts";

const RUN_TOOL = "subagent_run";
const CONTINUE_TOOL = "subagent_continue";

let stateDir: string;
let registry: Registry;
let parent: WorkspaceRecord;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pi-ws-pi-"));
  registry = openRegistry(join(stateDir, "registry.db"));
  registry.repositories.upsert({ commonDir: "/tmp/repo/.git", primaryPath: "/tmp/repo" });
  const id = registry.repositories.getByCommonDir("/tmp/repo/.git")?.id ?? "repo-1";
  // A bound workspace is a live parent only while its directory exists.
  await mkdir(join(stateDir, "parent"), { recursive: true });
  parent = registry.workspaces.markCreated(
    registry.workspaces.createIntent({
      repositoryId: id,
      kind: "root",
      provenance: "automatic",
      displayName: "workspace-1",
      path: join(stateDir, "parent"),
      lifecycle: "provisional",
    }).id,
  );
});

afterEach(async () => {
  registry.close();
  await rm(stateDir, { recursive: true, force: true });
});

function adapterWithChild(): DelegationAdapter {
  const base = createStubAdapter({
    tools: [
      {
        name: RUN_TOOL,
        parameters: ["agent", "task", "mode", "workspace_root"],
        workspaceField: "workspace_root",
      },
      { name: CONTINUE_TOOL, parameters: ["task_id"], workspaceField: null },
    ],
  });
  return {
    ...base,
    prepare: async (launch) => {
      const child = registry.workspaces.markCreated(
        registry.workspaces.createIntent({
          repositoryId: parent.repositoryId,
          kind: launch.role === "verify" ? "verify" : "worker",
          provenance: "delegated",
          displayName: "child",
          path: join(stateDir, `child-${launch.delegationId}`),
          parentWorkspaceId: parent.id,
          lifecycle: "provisional",
        }).id,
      );
      registry.delegations.attachChild(launch.delegationId, child.id);
      return {
        role: launch.role,
        policy: "isolated_write",
        decision: "isolated",
        workspaceId: child.id,
        workspaceRoot: child.path,
        reason: null,
      };
    },
  };
}

function state(
  adapter: DelegationAdapter,
  binding: SessionBinding = { kind: "managed", workspace: parent },
) {
  return runtimeState({
    adapter,
    binding,
    registry,
    stateDir,
    config: testConfig({ strict: true }),
    leases: binding.kind === "managed" ? new Map([[binding.workspace.id, 1]]) : new Map(),
  });
}

describe("interceptDelegation", () => {
  it("injects the prepared working directory and removes the internal plan field", async () => {
    const adapter = adapterWithChild();
    const input: Record<string, unknown> = { agent: "worker", task: "do it" };

    const result = await interceptDelegation({
      state: state(adapter),
      toolName: RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(typeof input.workspace_root).toBe("string");
    expect(existsInRegistry(registry, input.workspace_root as string)).toBe(true);
    expect(Object.keys(input)).not.toContain("pi_workspace_launch");
    expect(registry.delegations.list({ parentWorkspaceId: parent.id })).toHaveLength(1);
  });

  it("prepares one independent workspace per writer of the same-message batch", async () => {
    const adapter = adapterWithChild();
    const input: Array<Record<string, unknown>> = [{ agent: "worker" }, { agent: "worker" }];

    const result = await interceptDelegation({
      state: state(adapter),
      toolName: RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(input[0]?.workspace_root).not.toBe(input[1]?.workspace_root);
    expect(registry.delegations.list({ parentWorkspaceId: parent.id })).toHaveLength(2);
  });

  it("leaves a verifier untouched without a delegation row or child workspace", async () => {
    const adapter: DelegationAdapter = {
      ...adapterWithChild(),
      classify: ({ agent }) => (agent === "verify" ? "verify" : "worker"),
    };
    const input: Record<string, unknown> = { agent: "verify" };

    const result = await interceptDelegation({
      state: state(adapter),
      toolName: RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(input).toEqual({ agent: "verify" });
    expect(registry.delegations.list({ parentWorkspaceId: parent.id })).toHaveLength(0);
    expect(registry.workspaces.list({ parentWorkspaceId: parent.id })).toHaveLength(0);
  });

  it("blocks in strict mode and leaves the arguments untouched when preparation fails", async () => {
    const adapter: DelegationAdapter = {
      ...adapterWithChild(),
      prepare: async (launch) => ({
        role: launch.role,
        policy: "isolated_write",
        decision: "blocked",
        workspaceId: null,
        workspaceRoot: null,
        reason: "no child workspace available",
      }),
    };
    const input: Record<string, unknown> = { agent: "worker" };

    const result = await interceptDelegation({
      state: state(adapter),
      toolName: RUN_TOOL,
      toolInput: input,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("no child workspace available");
    expect(input).toEqual({ agent: "worker" });
    expect(registry.delegations.list()).toHaveLength(0);
    expect(registry.workspaces.list({ parentWorkspaceId: parent.id })).toHaveLength(0);
  });

  it("reports a degraded launch instead of failing silently when strict mode is off", async () => {
    const adapter: DelegationAdapter = {
      ...adapterWithChild(),
      prepare: async (launch) => ({
        role: launch.role,
        policy: "isolated_write",
        decision: "blocked",
        workspaceId: null,
        workspaceRoot: null,
        reason: "no child workspace available",
      }),
    };
    const notices: Array<{ kind: string; message: string }> = [];

    const result = await interceptDelegation({
      state: runtimeState({
        adapter,
        binding: { kind: "managed", workspace: parent },
        registry,
        stateDir,
        config: testConfig({ strict: false }),
        leases: new Map([[parent.id, 1]]),
      }),
      toolName: RUN_TOOL,
      toolInput: { agent: "worker" },
      report: (notice) => notices.push(notice),
    });

    expect(result).toBeNull();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe("warning");
    expect(notices[0]?.message).toContain("strict mode would block");
    expect(registry.delegations.list()).toHaveLength(0);
    expect(registry.workspaces.list({ parentWorkspaceId: parent.id })).toHaveLength(0);
  });

  it("blocks a write-capable launch in strict mode when the adapter is inactive", async () => {
    const adapter = createStubAdapter({ present: false, tools: [] });
    const result = await interceptDelegation({
      state: state(adapter),
      toolName: RUN_TOOL,
      toolInput: { agent: "worker" },
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("adapter");
  });

  it("blocks a managed worker continuation in strict mode when the adapter is inactive", async () => {
    const adapter = createStubAdapter({ present: false, tools: [] });
    const delegation = registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    registry.delegations.attachTask(delegation.id, "task-continue-inactive");
    const input: Record<string, unknown> = {
      task_id: "task-continue-inactive",
      prompt: "continue the work",
    };

    const result = await interceptDelegation({
      state: state(adapter),
      toolName: CONTINUE_TOOL,
      toolInput: input,
    });

    expect(result).toEqual({ block: true, reason: INACTIVE_ADAPTER_REASON });
    expect(input).toEqual({
      task_id: "task-continue-inactive",
      prompt: "continue the work",
    });
  });

  it("leaves read-only exploration on the parent workspace", async () => {
    const adapter = createStubAdapter({
      tools: [
        {
          name: RUN_TOOL,
          parameters: ["agent", "workspace_root"],
          workspaceField: "workspace_root",
        },
      ],
      classify: () => "explore",
      capabilitiesFor: () => ({ readOnlyEnforced: true }),
      prepare: async (launch) => ({
        role: launch.role,
        policy: "untouched",
        decision: "parent",
        workspaceId: parent.id,
        workspaceRoot: null,
        reason: null,
      }),
    });
    const input: Record<string, unknown> = { agent: "explore" };

    const result = await interceptDelegation({
      state: state(adapter),
      toolName: RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(input.workspace_root).toBeUndefined();
  });

  it("returns the guard refusal when the primary checkout branch cannot be read", async () => {
    const adapter = createStubAdapter({
      tools: [
        {
          name: RUN_TOOL,
          parameters: ["agent", "workspace_root"],
          workspaceField: "workspace_root",
        },
      ],
    });
    const result = await interceptDelegation({
      state: state(adapter, { kind: "primary", primaryPath: "/tmp/repo" }),
      toolName: RUN_TOOL,
      toolInput: { agent: "worker" },
    });
    expect(result).toEqual({ block: true, reason: UNKNOWN_PRIMARY_BRANCH_REASON });
  });

  it("passes continuations through without creating a delegation", async () => {
    const adapter = adapterWithChild();
    const existing = registry.delegations.create({ role: "worker", parentWorkspaceId: parent.id });
    registry.delegations.attachTask(existing.id, "task-1");
    const input: Record<string, unknown> = { task_id: "task-1", prompt: "continue" };
    const before = registry.delegations.list({ parentWorkspaceId: parent.id }).length;

    const result = await interceptDelegation({
      state: state(adapter),
      toolName: CONTINUE_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(registry.delegations.list({ parentWorkspaceId: parent.id })).toHaveLength(before);
    expect(input).toEqual({ task_id: "task-1", prompt: "continue" });
  });

  it("ignores tools that are not delegation launches", async () => {
    const adapter = adapterWithChild();
    const result = await interceptDelegation({
      state: state(adapter),
      toolName: "read",
      toolInput: { path: "a.ts" },
    });
    expect(result).toBeNull();
  });
});

function existsInRegistry(target: Registry, path: string): boolean {
  return target.workspaces.list().some((workspace) => workspace.path === path);
}
