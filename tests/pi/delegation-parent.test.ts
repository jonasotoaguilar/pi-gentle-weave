import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  continuationPlan,
  createGentleShellAdapter,
  GENTLE_SHELL_CONTINUE_TOOL,
  GENTLE_SHELL_RUN_TOOL,
  WORKSPACE_FIELD,
} from "../../src/core/adapter/index.ts";
import { createWorktree, resolveRepository } from "../../src/core/git/index.ts";
import {
  createRootWorkspace,
  emptyWorkspaceCleanupCandidates,
  removeWorkspace,
} from "../../src/core/lifecycle/index.ts";
import type { WorkspaceRecord } from "../../src/core/types.ts";
import { interceptDelegation } from "../../src/pi/delegation.ts";
import type { RuntimeRepository, RuntimeState, SessionBinding } from "../../src/pi/runtime.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import {
  blockerCodes,
  type ConfigPatch,
  type LifecycleFixture,
  setupLifecycle,
} from "../core/lifecycle/helpers.ts";
import { runtimeState } from "./fake.ts";

let h: LifecycleFixture;
let repository: RuntimeRepository;
let session: WorkspaceRecord;

interface FixtureInput {
  patch?: ConfigPatch;
}

async function setupParent(input: FixtureInput = {}): Promise<void> {
  h = await setupLifecycle(input.patch ?? {});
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
}

beforeEach(async () => {
  await setupParent();
});

afterEach(async () => {
  await h.cleanup();
});

function adapter() {
  const created = createGentleShellAdapter();
  created.discover(SHELL_TOOLS);
  return created;
}

function state(options: { strict?: boolean; enabled?: boolean } = {}): RuntimeState {
  const binding: SessionBinding = { kind: "managed", workspace: session };
  return runtimeState({
    adapter: adapter(),
    binding,
    registry: h.registry,
    repository,
    config: runtimeConfig(options),
    stateDir: h.stateDir,
    lease: { workspaceId: session.id, generation: 1 },
  });
}

function runtimeConfig(options: { strict?: boolean; enabled?: boolean }) {
  return {
    ...h.config,
    strict: options.strict ?? true,
    enabled: options.enabled ?? true,
  };
}

async function childOf(parentId: string): Promise<WorkspaceRecord[]> {
  return h.registry.workspaces.list({ parentWorkspaceId: parentId });
}

/** A worktree of this clone that no workspace owns yet. */
async function unmanagedWorktree(name: string): Promise<string> {
  const path = join(h.root, name);
  await createWorktree({
    repoPath: h.repo,
    path,
    branch: `external-${name}`,
    startPoint: "HEAD",
  });
  return await realpath(path);
}

describe("delegation parent", () => {
  it("takes the session worktree as the parent when the launch names no workspace", async () => {
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    const children = await childOf(session.id);
    expect(children).toHaveLength(1);
    const child = children[0];
    if (child === undefined) throw new Error("expected one child workspace");
    expect(input[WORKSPACE_FIELD]).toBe(child.path);
    expect(child.repositoryId).toBe(repository.id);
    expect(existsSync(child.path)).toBe(true);
    expect(getDelegation(child.id)?.parentWorkspaceId).toBe(session.id);
  });

  it("accepts a workspace root equal to the session worktree", async () => {
    const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: session.path };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    const children = await childOf(session.id);
    expect(children).toHaveLength(1);
    expect(input[WORKSPACE_FIELD]).toBe(children[0]?.path);
    expect(input[WORKSPACE_FIELD]).not.toBe(session.path);
  });

  it("borns the child from another registered managed workspace", async () => {
    const other = await createRootWorkspace({ ...h.context(), name: "feature" });
    const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: other.path };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    const children = await childOf(other.id);
    expect(children).toHaveLength(1);
    expect(await childOf(session.id)).toHaveLength(0);
    expect(input[WORKSPACE_FIELD]).toBe(children[0]?.path);
    const delegation = children[0] === undefined ? null : getDelegation(children[0].id);
    expect(delegation?.parentWorkspaceId).toBe(other.id);
  });

  it("registers an unmanaged worktree once and reuses it on a second launch", async () => {
    const path = await unmanagedWorktree("shared-branch");
    const first: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: path };
    const second: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: path };

    expect(
      await interceptDelegation({
        state: state(),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: first,
      }),
    ).toBeNull();
    expect(
      await interceptDelegation({
        state: state(),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: second,
      }),
    ).toBeNull();

    const externals = h.registry.workspaces.list({ provenance: "external" });
    expect(externals).toHaveLength(1);
    const external = externals[0];
    if (external === undefined) throw new Error("expected the external worktree to be registered");
    expect(external.path).toBe(path);
    expect(external.kind).toBe("root");
    expect(existsSync(path)).toBe(true);
    expect(await childOf(external.id)).toHaveLength(2);
    expect(first[WORKSPACE_FIELD]).not.toBe(second[WORKSPACE_FIELD]);
    expect(first[WORKSPACE_FIELD]).not.toBe(path);

    const candidates = await emptyWorkspaceCleanupCandidates(h.context());
    expect(candidates.map((candidate) => candidate.workspace.id)).not.toContain(external.id);
    const refusal = await blockerCodes(
      removeWorkspace({ ...h.context(), workspaceId: external.id, discardDirty: true }),
    );
    expect(refusal).toContain("provenance:external");
    expect(existsSync(external.path)).toBe(true);
  });

  it("refuses the protected primary checkout in strict mode", async () => {
    const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: h.repo };
    const notices: string[] = [];

    const result = await interceptDelegation({
      state: state({ strict: true }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
      report: (notice) => notices.push(notice.message),
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toMatch(/primary checkout/);
    expect(input[WORKSPACE_FIELD]).toBe(h.repo);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list({ kind: "worker" })).toHaveLength(0);
    expect(notices).toHaveLength(0);
  });

  it("warns about the protected primary checkout outside strict mode", async () => {
    const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: h.repo };
    const notices: string[] = [];

    const result = await interceptDelegation({
      state: state({ strict: false }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
      report: (notice) => notices.push(notice.message),
    });

    expect(result).toBeNull();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("primary checkout");
    expect(input[WORKSPACE_FIELD]).toBe(h.repo);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list({ kind: "worker" })).toHaveLength(0);
  });

  it("leaves a workspace root outside the clone untouched", async () => {
    const outside = join(h.root, "another-project");
    await mkdir(outside, { recursive: true });
    const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: outside };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(input).toEqual({ agent: "worker", [WORKSPACE_FIELD]: outside });
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list({ kind: "worker" })).toHaveLength(0);
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
  });

  it("leaves a repository root launch untouched in strict mode", async () => {
    const original = {
      agent: "worker",
      task: "explore another project",
      repository_root: "/other",
    };
    const input: Record<string, unknown> = { ...original };
    const notices: string[] = [];

    const result = await interceptDelegation({
      state: state({ strict: true }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
      report: (notice) => notices.push(notice.message),
    });

    expect(result).toBeNull();
    expect(input).toEqual(original);
    expect(notices).toHaveLength(0);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list({ kind: "worker" })).toHaveLength(0);
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
  });

  it("leaves read-only exploration untouched", async () => {
    const input: Record<string, unknown> = { agent: "explore", task: "map the repository" };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(input).toEqual({ agent: "explore", task: "map the repository" });
    expect(h.registry.workspaces.list({ kind: "worker" })).toHaveLength(0);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(await childOf(session.id)).toHaveLength(0);
  });

  it("applies each rule per entry of one batch", async () => {
    const other = await createRootWorkspace({ ...h.context(), name: "feature" });
    const externalPath = await unmanagedWorktree("batch-target");
    const batch: Array<Record<string, unknown>> = [
      { agent: "worker", task: "other project", repository_root: "/other" },
      { agent: "worker", task: "isolated in feature", [WORKSPACE_FIELD]: other.path },
      { agent: "worker", task: "isolated in session" },
      { agent: "explore", task: "read only" },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toBeNull();
    expect(batch[0]).toEqual({ agent: "worker", task: "other project", repository_root: "/other" });
    expect(batch[1]?.[WORKSPACE_FIELD]).not.toBe(other.path);
    expect(batch[2]?.[WORKSPACE_FIELD]).not.toBe(undefined);
    expect(batch[3]).toEqual({ agent: "explore", task: "read only" });
    expect(await childOf(other.id)).toHaveLength(1);
    expect(await childOf(session.id)).toHaveLength(1);
    // Exploration is not managed: it records no delegation and gets no child.
    const records = h.registry.delegations.list();
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.role === "worker")).toBe(true);
    expect(records.filter((record) => record.childWorkspaceId === null)).toHaveLength(0);
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
    expect(existsSync(externalPath)).toBe(true);
  });

  it("keeps the concurrent-children bound per parent", async () => {
    await h.cleanup();
    await setupParent({ patch: { retention: { maxConcurrentChildren: 1, keepChangesets: true } } });
    const first = await createRootWorkspace({ ...h.context(), name: "first" });
    const second = await createRootWorkspace({ ...h.context(), name: "second" });
    const crowded = await createRootWorkspace({ ...h.context(), name: "crowded" });

    const independent = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: [
        { agent: "worker", [WORKSPACE_FIELD]: first.path },
        { agent: "worker", [WORKSPACE_FIELD]: second.path },
      ],
    });

    expect(independent).toBeNull();
    expect(await childOf(first.id)).toHaveLength(1);
    expect(await childOf(second.id)).toHaveLength(1);

    const refused = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: [
        { agent: "worker", [WORKSPACE_FIELD]: crowded.path },
        { agent: "worker", [WORKSPACE_FIELD]: crowded.path },
      ],
    });

    expect(refused?.block).toBe(true);
    expect(refused?.reason).toMatch(/configured bound of 1/);
    expect(await childOf(crowded.id)).toHaveLength(1);
  });

  it("creates nothing when the extension is disabled", async () => {
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };

    const result = await interceptDelegation({
      state: state({ enabled: false }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(await childOf(session.id)).toHaveLength(0);
  });

  it("keeps resuming the recorded workspace on continuation", async () => {
    const launch: Record<string, unknown> = { agent: "worker", task: "implement" };
    await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: launch,
    });
    const child = (await childOf(session.id))[0];
    if (child === undefined) throw new Error("expected one child workspace");
    const delegation = getDelegation(child.id);
    if (delegation === null) throw new Error("expected the delegation of the child workspace");
    h.registry.delegations.attachTask(delegation.id, "task-42");
    h.registry.delegations.setIntegrationStatus(delegation.id, "pending");
    const input: Record<string, unknown> = { task_id: "task-42", prompt: "finish" };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_CONTINUE_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(input).toEqual({ task_id: "task-42", prompt: "finish" });
    expect(h.registry.delegations.list()).toHaveLength(1);
    const plan = continuationPlan({
      registry: h.registry,
      delegationId: delegation.id,
      priorIntegration: "pending",
    });
    expect(plan.action).toBe("resume");
    expect(plan.workspaceRoot).toBe(child.path);
  });
});

function getDelegation(childWorkspaceId: string) {
  const records = h.registry.delegations.list({ childWorkspaceId });
  return records[0] ?? null;
}

describe("delegation parent of a session in an unmanaged worktree", () => {
  /** A session started in a worktree of this clone that no workspace manages yet. */
  function unmanagedState(path: string): RuntimeState {
    const binding: SessionBinding = { kind: "unmanaged", path };
    return runtimeState({
      adapter: adapter(),
      binding,
      registry: h.registry,
      repository,
      config: h.config,
      stateDir: h.stateDir,
    });
  }

  it("uses the session's own worktree as parent and registers it once", async () => {
    const path = await unmanagedWorktree("session-worktree");
    const first: Record<string, unknown> = { agent: "worker", task: "implement" };
    const second: Record<string, unknown> = { agent: "worker", task: "implement the fix" };

    expect(
      await interceptDelegation({
        state: unmanagedState(path),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: first,
      }),
    ).toBeNull();
    expect(
      await interceptDelegation({
        state: unmanagedState(path),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: second,
      }),
    ).toBeNull();

    const externals = h.registry.workspaces.list({ provenance: "external" });
    expect(externals).toHaveLength(1);
    const external = externals[0];
    if (external === undefined) throw new Error("expected the session worktree to be registered");
    expect(external.path).toBe(path);
    expect(external.kind).toBe("root");
    expect(existsSync(path)).toBe(true);
    expect(await childOf(external.id)).toHaveLength(2);
    expect(first[WORKSPACE_FIELD]).not.toBe(path);
    expect(first[WORKSPACE_FIELD]).not.toBe(second[WORKSPACE_FIELD]);
  });

  it("records nothing for an explore launched from the unmanaged worktree", async () => {
    const path = await unmanagedWorktree("explore-worktree");
    const input: Record<string, unknown> = { agent: "explore", task: "map the repository" };

    expect(
      await interceptDelegation({
        state: unmanagedState(path),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: input,
      }),
    ).toBeNull();

    expect(input).toEqual({ agent: "explore", task: "map the repository" });
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
    expect(h.registry.delegations.list()).toHaveLength(0);
  });

  it("still fails closed for a writer in the protected primary checkout", async () => {
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };
    const primary: SessionBinding = { kind: "primary", primaryPath: h.repo };

    const result = await interceptDelegation({
      state: runtimeState({
        adapter: adapter(),
        binding: primary,
        registry: h.registry,
        repository,
        config: h.config,
        stateDir: h.stateDir,
      }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toMatch(/no managed workspace is bound/);
    expect(input).toEqual({ agent: "worker", task: "implement" });
    expect(h.registry.delegations.list()).toHaveLength(0);
  });
});

describe("delegation parent of an unbound session", () => {
  it("creates no child for a launch that delegates to another project", async () => {
    const binding: SessionBinding = { kind: "primary", primaryPath: h.repo };
    const input: Record<string, unknown> = { agent: "worker", repository_root: "/other" };

    const result = await interceptDelegation({
      state: runtimeState({
        adapter: adapter(),
        binding,
        registry: h.registry,
        repository,
        config: h.config,
        stateDir: h.stateDir,
      }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(input).toEqual({ agent: "worker", repository_root: "/other" });
    expect(h.registry.delegations.list()).toHaveLength(0);
  });
});

describe("delegation parent outside strict mode", () => {
  it("still isolates a writer launched from another managed workspace", async () => {
    const other = await createRootWorkspace({ ...h.context(), name: "feature" });
    const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: other.path };

    const result = await interceptDelegation({
      state: state({ strict: false }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(await childOf(other.id)).toHaveLength(1);
    expect(input[WORKSPACE_FIELD]).not.toBe(other.path);
  });
});
