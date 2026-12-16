import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createGentleShellAdapter,
  GENTLE_SHELL_RUN_TOOL,
  WORKSPACE_FIELD,
} from "../../lib/adapter/index.ts";
import { scanForAdoptedWorktrees } from "../../lib/adoption.ts";
import { interceptDelegation } from "../../lib/delegation.ts";
import { resolveRepository } from "../../lib/git/index.ts";
import { createOrReuseOddWorkspace, createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { retainWorkerResult } from "../../lib/reconcile/index.ts";
import type { RuntimeRepository, RuntimeState, SessionBinding } from "../../lib/runtime.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { commitAll, git, writeFileAt } from "../core/git/helpers.ts";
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
});

afterEach(async () => {
  await h.cleanup();
});

/** A root workspace owning one ODD, used as the bound session workspace. */
async function oddSession(oddPath = "odd/tasks/my-feature.md", oddTitle = "My Cool Feature!") {
  const result = await createOrReuseOddWorkspace(h.context({ oddPath, oddTitle }));
  return result.workspace;
}

function adapter() {
  const created = createGentleShellAdapter();
  created.discover(SHELL_TOOLS);
  return created;
}

function stateFor(workspace: WorkspaceRecord): RuntimeState {
  const binding: SessionBinding = { kind: "managed", workspace };
  return runtimeState({
    adapter: adapter(),
    binding,
    registry: h.registry,
    repository,
    config: { ...h.config, strict: true, enabled: true },
    stateDir: h.stateDir,
    leases: new Map([[workspace.id, 1]]),
  });
}

async function onlyChild(parentId: string): Promise<WorkspaceRecord> {
  const children = h.registry.workspaces.list({ parentWorkspaceId: parentId });
  if (children.length !== 1 || children[0] === undefined) {
    throw new Error(`expected one child of ${parentId}, found ${children.length}`);
  }
  return children[0];
}

describe("delegation into an ODD sub-workspace", () => {
  it("derives `<odd-slug>--<role>` from the bound ODD with the parent branch HEAD as base", async () => {
    session = await oddSession();
    await writeFileAt(session.path, "parent-work.txt", "parent work\n");
    const parentHead = await commitAll(session.path, "parent branch work");
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };

    const result = await interceptDelegation({
      state: stateFor(session),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    const child = await onlyChild(session.id);
    expect(input[WORKSPACE_FIELD]).toBe(child.path);
    expect(child.displayName).toBe("my-cool-feature--worker");
    expect(child.kind).toBe("worker");
    expect(child.provenance).toBe("delegated");
    expect(child.parentWorkspaceId).toBe(session.id);
    expect(child.primaryOdd).toEqual(session.primaryOdd);
    expect(child.activeOdd).toBe(session.activeOdd);
    expect(child.baseRevision).toBe(parentHead);
    expect((await git(child.path, ["rev-parse", "HEAD"])).trim()).toBe(parentHead);
    expect(await readFile(join(child.path, "parent-work.txt"), "utf8")).toBe("parent work\n");
    const delegations = h.registry.delegations.list({ parentWorkspaceId: session.id });
    expect(delegations).toHaveLength(1);
    expect(delegations[0]?.childWorkspaceId).toBe(child.id);
    expect(delegations[0]?.role).toBe("worker");
  });

  it("leaves a verify launch untouched with no sub-workspace or delegation row", async () => {
    session = await oddSession();
    const input: Record<string, unknown> = { agent: "verify", task: "check" };

    const result = await interceptDelegation({
      state: stateFor(session),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    expect(input).toEqual({ agent: "verify", task: "check" });
    expect(h.registry.workspaces.list({ parentWorkspaceId: session.id })).toHaveLength(0);
    expect(h.registry.delegations.list({ parentWorkspaceId: session.id })).toHaveLength(0);
  });

  it("records the same parent and completion correlation as an ordinary child", async () => {
    session = await oddSession();
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };
    await interceptDelegation({
      state: stateFor(session),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });
    const child = await onlyChild(session.id);
    const delegation = h.registry.delegations.list({ parentWorkspaceId: session.id })[0];
    if (delegation === undefined) throw new Error("expected a delegation record");
    expect(Object.keys(input)).not.toContain("pi_workspace_launch");

    // Retention captures the child delta exactly as for an ordinary child, leaving the
    // parent worktree untouched until the parent decides.
    await writeFileAt(child.path, "child-work.txt", "child work\n");
    const retained = await retainWorkerResult({
      registry: h.registry,
      config: h.config,
      childWorkspaceId: child.id,
      stateDir: h.stateDir,
      lockDir: h.stateDir,
    });
    expect(retained.empty).toBe(false);
    expect(retained.files.changed).toContain("child-work.txt");
    expect(existsSync(join(session.path, "child-work.txt"))).toBe(false);
    expect(retained.integrationId).not.toBeNull();
    expect(h.registry.integrations.get(retained.integrationId ?? "")?.status).toBe("pending");
    expect(delegation.parentWorkspaceId).toBe(session.id);
    expect(delegation.childWorkspaceId).toBe(child.id);
  });

  it("lets an explicit workspace_root win over the session-derived sub-workspace", async () => {
    session = await oddSession("odd/tasks/session-feature.md", "Session Feature");
    const explicit = await oddSession("odd/tasks/explicit-feature.md", "Explicit Feature");
    const input: Record<string, unknown> = {
      agent: "worker",
      task: "implement",
      [WORKSPACE_FIELD]: explicit.path,
    };

    const result = await interceptDelegation({
      state: stateFor(session),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    const child = await onlyChild(explicit.id);
    expect(child.parentWorkspaceId).toBe(explicit.id);
    expect(child.displayName).toBe("explicit-feature--worker");
    expect(child.primaryOdd).toEqual(explicit.primaryOdd);
    expect(child.activeOdd).toBe(explicit.activeOdd);
    expect(input[WORKSPACE_FIELD]).toBe(child.path);
    expect(await h.registry.workspaces.list({ parentWorkspaceId: session.id })).toHaveLength(0);
    const delegation = h.registry.delegations.list({ parentWorkspaceId: explicit.id })[0];
    expect(delegation?.childWorkspaceId).toBe(child.id);
  });

  it("delegates exactly as today for a session with no bound ODD", async () => {
    session = await createRootWorkspace({ ...h.context(), name: "session" });
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };

    const result = await interceptDelegation({
      state: stateFor(session),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    const child = await onlyChild(session.id);
    expect(input[WORKSPACE_FIELD]).toBe(child.path);
    // Today's ordinary child: named after its parent, detached, no ODD refs.
    expect(child.displayName).toBe("session--worker");
    expect(child.namingSource).toBe("manual");
    expect(child.branch).toBeNull();
    expect(child.provenance).toBe("delegated");
    expect(child.primaryOdd).toBeNull();
    expect(child.activeOdd).toBeNull();
    expect(existsSync(child.path)).toBe(true);
    const delegations = h.registry.delegations.list({ parentWorkspaceId: session.id });
    expect(delegations).toHaveLength(1);
    expect(delegations[0]?.childWorkspaceId).toBe(child.id);
  });

  it("is skipped by the adoption scan because the sub-workspace is already managed", async () => {
    session = await oddSession();
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };
    await interceptDelegation({
      state: stateFor(session),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });
    const child = await onlyChild(session.id);

    const scanState = stateFor(session);
    scanState.knownWorktrees = new Set<string>();
    const scan = await scanForAdoptedWorktrees({ state: scanState, host: {}, cwd: h.repo });

    expect(scan.errors).toEqual([]);
    expect(scan.adopted.map((workspace) => workspace.path)).not.toContain(child.path);
    expect(scan.adopted).toHaveLength(0);
    expect(h.registry.workspaces.get(child.id)?.kind).toBe("worker");
  });
});
