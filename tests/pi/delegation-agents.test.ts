import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createGentleShellAdapter,
  GENTLE_SHELL_RUN_TOOL,
  WORKSPACE_FIELD,
} from "../../lib/adapter/index.ts";
import { interceptDelegation } from "../../lib/delegation.ts";
import { resolveRepository } from "../../lib/git/index.ts";
import { primaryCheckoutReason } from "../../lib/guard.ts";
import { createRootWorkspace } from "../../lib/lifecycle/index.ts";
import type { RuntimeRepository, RuntimeState, SessionBinding } from "../../lib/runtime.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import { runtimeState } from "./fake.ts";

let h: LifecycleFixture;
let repository: RuntimeRepository;
let session: WorkspaceRecord;

beforeEach(async () => {
  h = await setupLifecycle();
  const info = await resolveRepository(h.repo);
  const record = h.registry.repositories.upsert({
    commonDir: info.commonDir,
    primaryPath: info.primaryPath,
  });
  repository = {
    id: record.id,
    commonDir: record.commonDir,
    topLevel: info.topLevel,
    primaryPath: record.primaryPath,
  };
  session = await createRootWorkspace({ ...h.context(), name: "session" });
});

afterEach(async () => {
  await h.cleanup();
});

function adapter() {
  const created = createGentleShellAdapter();
  created.discover(SHELL_TOOLS);
  return created;
}

function state(strict = true): RuntimeState {
  const binding: SessionBinding = { kind: "managed", workspace: session };
  return runtimeState({
    adapter: adapter(),
    binding,
    registry: h.registry,
    repository,
    config: { ...h.config, strict },
    stateDir: h.stateDir,
    leases: new Map([[session.id, 1]]),
  });
}

async function childOf(parentId: string): Promise<WorkspaceRecord[]> {
  return h.registry.workspaces.list({ parentWorkspaceId: parentId });
}

describe("real Gentle Shell agent names", () => {
  it("isolates gentle-ai-worker and jd-fix-agent in their own child workspaces", async () => {
    const batch: Array<Record<string, unknown>> = [
      { agent: "gentle-ai-worker", task: "implement the change" },
      { agent: "jd-fix-agent", task: "fix the defect" },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toBeNull();
    const children = await childOf(session.id);
    expect(children).toHaveLength(2);
    expect(children.map((child) => child.kind)).toEqual(["worker", "worker"]);
    expect(batch[0]?.[WORKSPACE_FIELD]).toBe(children[0]?.path);
    expect(batch[1]?.[WORKSPACE_FIELD]).toBe(children[1]?.path);
    const records = h.registry.delegations.list();
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.role === "worker")).toBe(true);
  });

  it("isolates any agent whose name contains worker, case-insensitively", async () => {
    const batch: Array<Record<string, unknown>> = [
      { agent: "frontend-worker", task: "implement the change" },
      { agent: "Worker", task: "implement another change" },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toBeNull();
    const children = await childOf(session.id);
    expect(children).toHaveLength(2);
    expect(children.map((child) => child.kind)).toEqual(["worker", "worker"]);
    expect(batch[0]?.[WORKSPACE_FIELD]).toBe(children[0]?.path);
    expect(batch[1]?.[WORKSPACE_FIELD]).toBe(children[1]?.path);
    const records = h.registry.delegations.list();
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.role === "worker")).toBe(true);
  });

  it("keeps gentle-ai-verify untouched with no child workspace or delegation row", async () => {
    const input: Record<string, unknown> = {
      agent: "gentle-ai-verify",
      task: "verify the change",
      [WORKSPACE_FIELD]: session.path,
    };
    const original = { ...input };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(await childOf(session.id)).toHaveLength(0);
    expect(input).toEqual(original);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list({ kind: "verify" })).toHaveLength(0);
  });

  it("leaves every other agent byte-identical with no rows, even in strict mode", async () => {
    const agents = [
      "gentle-ai-explore",
      "gentle-ai-review",
      "jd-judge-a",
      "jd-judge-b",
      "an-agent-nobody-declared",
    ];
    for (const agent of agents) {
      const original = { agent, task: "do the task", [WORKSPACE_FIELD]: session.path };
      const input: Record<string, unknown> = { ...original };
      const notices: string[] = [];

      const result = await interceptDelegation({
        state: state(true),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: input,
        report: (notice) => notices.push(notice.message),
      });

      expect(result, agent).toBeNull();
      expect(input, agent).toEqual(original);
      expect(notices, agent).toHaveLength(0);
      expect(h.registry.delegations.list({}), agent).toHaveLength(0);
      expect(h.registry.workspaces.list({ kind: "worker" }), agent).toHaveLength(0);
      expect(h.registry.workspaces.list({ provenance: "external" }), agent).toHaveLength(0);
      expect(await childOf(session.id), agent).toHaveLength(0);
    }
  });

  it("leaves a judge that names another project untouched", async () => {
    const original = { agent: "jd-judge-a", task: "judge", repository_root: "/another-project" };
    const input: Record<string, unknown> = { ...original };

    const result = await interceptDelegation({
      state: state(true),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(input).toEqual(original);
    expect(h.registry.delegations.list()).toHaveLength(0);
  });
});

describe("real Gentle Shell agent names without a bound workspace", () => {
  it("still fails closed for gentle-ai-worker in the protected primary checkout", async () => {
    const input: Record<string, unknown> = { agent: "gentle-ai-worker", task: "implement" };

    const result = await interceptDelegation({
      state: runtimeState({
        adapter: adapter(),
        binding: { kind: "primary", primaryPath: h.repo },
        registry: h.registry,
        repository,
        config: h.config,
        stateDir: h.stateDir,
      }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toBe(primaryCheckoutReason("main"));
    expect(input).toEqual({ agent: "gentle-ai-worker", task: "implement" });
    expect(h.registry.delegations.list()).toHaveLength(0);
  });

  it("does not refuse a judge, explorer or verifier from the protected primary checkout", async () => {
    for (const agent of ["jd-judge-a", "gentle-ai-explore", "gentle-ai-verify", "verify"]) {
      const input: Record<string, unknown> = { agent, task: "read" };

      const result = await interceptDelegation({
        state: runtimeState({
          adapter: adapter(),
          binding: { kind: "primary", primaryPath: h.repo },
          registry: h.registry,
          repository,
          config: h.config,
          stateDir: h.stateDir,
        }),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: input,
      });

      expect(result, agent).toBeNull();
      expect(input, agent).toEqual({ agent, task: "read" });
    }
  });
});
