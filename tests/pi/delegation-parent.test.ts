import { existsSync, readFileSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  continuationPlan,
  createGentleShellAdapter,
  GENTLE_SHELL_CONTINUE_TOOL,
  GENTLE_SHELL_RUN_TOOL,
  WORKSPACE_FIELD,
} from "../../lib/adapter/index.ts";
import { interceptDelegation, NO_MANAGED_WORKSPACE_REASON } from "../../lib/delegation.ts";
import { createWorktree, resolveRepository } from "../../lib/git/index.ts";
import { primaryCheckoutReason } from "../../lib/guard.ts";
import {
  adoptExternalWorktree,
  archiveWorkspace,
  createRootWorkspace,
  removeWorkspace,
} from "../../lib/lifecycle/index.ts";
import { retainWorkerResult } from "../../lib/reconcile/index.ts";
import { acquireLease, processStartMarker } from "../../lib/registry/index.ts";
import type { RuntimeRepository, RuntimeState, SessionBinding } from "../../lib/runtime.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { SHELL_TOOLS } from "../core/adapter/helpers.ts";
import { git } from "../core/git/helpers.ts";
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

function state(
  options: { strict?: boolean; enabled?: boolean; repository?: RuntimeRepository } = {},
): RuntimeState {
  const binding: SessionBinding = { kind: "managed", workspace: session };
  return runtimeState({
    adapter: adapter(),
    binding,
    registry: h.registry,
    repository: options.repository ?? repository,
    config: runtimeConfig(options),
    stateDir: h.stateDir,
    leases: new Map([[session.id, 1]]),
  });
}

function runtimeConfig(options: { strict?: boolean; enabled?: boolean }) {
  return {
    ...h.config,
    strict: options.strict ?? true,
    enabled: options.enabled ?? true,
  };
}

/** A session started in a worktree of this clone that no workspace manages yet. */
function unmanagedState(path: string, options: { strict?: boolean } = {}): RuntimeState {
  const binding: SessionBinding = { kind: "unmanaged", path };
  return runtimeState({
    adapter: adapter(),
    binding,
    registry: h.registry,
    repository,
    config: runtimeConfig(options),
    stateDir: h.stateDir,
  });
}

async function childOf(parentId: string): Promise<WorkspaceRecord[]> {
  return h.registry.workspaces.list({ parentWorkspaceId: parentId });
}

/**
 * Raw bytes of the registry database, WAL included.
 *
 * Writes land in the WAL file while the connection is open, so both files are read: any write a
 * blocked launch leaves behind shows up as a difference.
 */
function registryBytes(): string {
  return [h.registry.dbPath, `${h.registry.dbPath}-wal`]
    .map((path) => (existsSync(path) ? readFileSync(path).toString("base64") : ""))
    .join("|");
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

/** Put a regular file where a directory was: the path, and everything below it, stops being one. */
async function replaceWithFile(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
  await writeFile(path, "not a directory\n", "utf8");
}

/** The Git worktree list of the fixture repository, as one comparable string. */
async function worktreeList(): Promise<string> {
  return await git(h.repo, ["worktree", "list", "--porcelain"]);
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

  it("refuses a parent leased by another live session", async () => {
    const other = await createRootWorkspace({ ...h.context(), name: "feature" });
    acquireLease(
      other.id,
      {
        sessionId: "another-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: h.registry.dbPath },
    );
    const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: other.path };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("feature");
    expect(result?.reason).toContain(other.path);
    expect(result?.reason).toContain("another-session");
    expect(result?.reason).toContain(`pid ${process.pid}`);
    expect(result?.reason).toMatch(/nothing was created/);
    expect(input[WORKSPACE_FIELD]).toBe(other.path);
    expect(await childOf(other.id)).toHaveLength(0);
    expect(h.registry.delegations.list()).toHaveLength(0);
  });

  it("prepares the child when the parent lease belongs to the delegating session", async () => {
    const other = await createRootWorkspace({ ...h.context(), name: "owned" });
    acquireLease(
      other.id,
      { sessionId: "session-1", pid: process.pid, startMarker: processStartMarker(process.pid) },
      { dbPath: h.registry.dbPath },
    );
    const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: other.path };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    const children = await childOf(other.id);
    expect(children).toHaveLength(1);
    expect(input[WORKSPACE_FIELD]).toBe(children[0]?.path);
    expect(h.registry.delegations.list()).toHaveLength(1);
  });

  it("refuses a parent whose registry record is archived", async () => {
    const archived = await createRootWorkspace({ ...h.context(), name: "retired" });
    await archiveWorkspace({ ...h.context(), workspaceId: archived.id });
    expect(existsSync(archived.path)).toBe(true);
    const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: archived.path };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("retired");
    expect(result?.reason).toContain(archived.path);
    expect(result?.reason).toContain("the registry lifecycle is archived");
    expect(result?.reason).toMatch(/nothing was created/);
    expect(input[WORKSPACE_FIELD]).toBe(archived.path);
    expect(await childOf(archived.id)).toHaveLength(0);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
  });

  it("fails closed when the bound workspace has no directory any more", async () => {
    const recordsBefore = h.registry.workspaces.list();
    const bytesBefore = registryBytes();
    await rm(session.path, { recursive: true, force: true });

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: { agent: "worker", task: "implement" },
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toBe(NO_MANAGED_WORKSPACE_REASON);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(await childOf(session.id)).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(recordsBefore);
    expect(registryBytes()).toBe(bytesBefore);
  });

  it("fails closed when the bound workspace is archived after the session bound it", async () => {
    // The binding is a session-start snapshot: the session knows the workspace as live.
    const bound = state();
    await archiveWorkspace({ ...h.context(), workspaceId: session.id });
    expect(existsSync(session.path)).toBe(true);
    const recordsBefore = h.registry.workspaces.list();
    const bytesBefore = registryBytes();

    const result = await interceptDelegation({
      state: bound,
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: { agent: "worker", task: "implement" },
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toBe(NO_MANAGED_WORKSPACE_REASON);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(await childOf(session.id)).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(recordsBefore);
    expect(registryBytes()).toBe(bytesBefore);
  });

  /** An entry a strict batch refuses: a retired parent, or one leased by another live session. */
  async function refusedEntry(kind: "retired" | "leased"): Promise<Record<string, unknown>> {
    if (kind === "retired") {
      const archived = await createRootWorkspace({ ...h.context(), name: "retired" });
      await archiveWorkspace({ ...h.context(), workspaceId: archived.id });
      return { agent: "worker", task: "retired", [WORKSPACE_FIELD]: archived.path };
    }
    const leased = await createRootWorkspace({ ...h.context(), name: "leased" });
    acquireLease(
      leased.id,
      {
        sessionId: "another-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: h.registry.dbPath },
    );
    return { agent: "worker", task: "leased", [WORKSPACE_FIELD]: leased.path };
  }

  it.each(["retired", "leased"] as const)(
    "registers nothing when a strict batch blocks on a %s parent, in both orders",
    async (kind) => {
      const externalPath = await unmanagedWorktree(`blocked-${kind}`);
      const refused = await refusedEntry(kind);
      const externalEntry = () =>
        ({ agent: "worker", task: "external", [WORKSPACE_FIELD]: externalPath }) as Record<
          string,
          unknown
        >;
      const recordsBefore = h.registry.workspaces.list();
      const bytesBefore = registryBytes();

      for (const batch of [
        [externalEntry(), refused],
        [refused, externalEntry()],
      ]) {
        const result = await interceptDelegation({
          state: state(),
          toolName: GENTLE_SHELL_RUN_TOOL,
          toolInput: batch,
        });

        expect(result?.block).toBe(true);
        expect(result?.reason).toMatch(/nothing was created/);
        expect(h.registry.delegations.list()).toHaveLength(0);
        expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
        expect(h.registry.workspaces.list()).toEqual(recordsBefore);
        expect(registryBytes()).toBe(bytesBefore);
      }
    },
  );

  it("registers the external worktree once when no entry of the batch is refused", async () => {
    const externalPath = await unmanagedWorktree("control-target");
    const batch: Array<Record<string, unknown>> = [
      { agent: "worker", task: "external", [WORKSPACE_FIELD]: externalPath },
      { agent: "worker", task: "session" },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toBeNull();
    const externals = h.registry.workspaces.list({ provenance: "external" });
    expect(externals).toHaveLength(1);
    const external = externals[0];
    if (external === undefined) throw new Error("expected the external worktree to be registered");
    expect(external.path).toBe(externalPath);
    // The child is born from that worktree and the launch points at the child, not at the parent.
    expect(await childOf(external.id)).toHaveLength(1);
    expect(await childOf(session.id)).toHaveLength(1);
    expect(batch[0]?.[WORKSPACE_FIELD]).not.toBe(externalPath);
    expect(h.registry.delegations.list()).toHaveLength(2);
  });

  it("adopts each distinct external parent once and rewrites every entry of its batch", async () => {
    const first = await unmanagedWorktree("batch-first");
    const second = await unmanagedWorktree("batch-second");
    const batch: Array<Record<string, unknown>> = [
      { agent: "worker", task: "first", [WORKSPACE_FIELD]: first },
      { agent: "worker", task: "second", [WORKSPACE_FIELD]: second },
      { agent: "worker", task: "first again", [WORKSPACE_FIELD]: first },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toBeNull();
    const externals = h.registry.workspaces.list({ provenance: "external" });
    // One registration per distinct path, although the batch names the first path twice.
    expect(externals.map((workspace) => workspace.path).sort()).toEqual([first, second].sort());
    const firstParent = externals.find((workspace) => workspace.path === first);
    const secondParent = externals.find((workspace) => workspace.path === second);
    if (firstParent === undefined || secondParent === undefined) {
      throw new Error("expected both external worktrees to be registered");
    }
    const firstChildren = await childOf(firstParent.id);
    const secondChildren = await childOf(secondParent.id);
    expect(firstChildren).toHaveLength(2);
    expect(secondChildren).toHaveLength(1);
    expect(h.registry.delegations.list()).toHaveLength(3);

    const one = batch[0]?.[WORKSPACE_FIELD];
    const two = batch[1]?.[WORKSPACE_FIELD];
    const again = batch[2]?.[WORKSPACE_FIELD];
    // Each launch points at the child born from the worktree it named, never at the worktree.
    expect([String(one), String(again)].sort()).toEqual(
      firstChildren.map((child) => child.path).sort(),
    );
    expect(two).toBe(secondChildren[0]?.path);
    for (const path of [one, two, again]) {
      expect(path).toBeTypeOf("string");
      expect([first, second]).not.toContain(path);
      expect(existsSync(String(path))).toBe(true);
    }
  });

  it("creates nothing when a batch of two holds an external entry that cannot be adopted", async () => {
    const path = await unmanagedWorktree("unadoptable");
    const registered = await adoptExternalWorktree({ ...h.context(), repoPath: h.repo, path });
    // Its registry row no longer occupies that path while its administrative directory and identity
    // marker still do: the worktree resolves as external again and adoption refuses it.
    h.registry.workspaces.updatePath(registered.id, join(h.root, "displaced"));
    const recordsBefore = h.registry.workspaces.list();
    const journalBefore = h.registry.journal.list();
    const bytesBefore = registryBytes();
    const worktreesBefore = await git(h.repo, ["worktree", "list", "--porcelain"]);
    const batch: Array<Record<string, unknown>> = [
      { agent: "worker", task: "session child" },
      { agent: "worker", task: "unadoptable", [WORKSPACE_FIELD]: path },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(path);
    expect(result?.reason).toMatch(/nothing was created/);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(await childOf(session.id)).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(recordsBefore);
    expect(h.registry.journal.list()).toEqual(journalBefore);
    expect(registryBytes()).toBe(bytesBefore);
    expect(await git(h.repo, ["worktree", "list", "--porcelain"])).toBe(worktreesBefore);
    expect(batch[1]?.[WORKSPACE_FIELD]).toBe(path);
  });

  it("names the registration that survives when a later external entry cannot be adopted", async () => {
    const valid = await unmanagedWorktree("kept-external");
    const path = await unmanagedWorktree("unadoptable-second");
    const registered = await adoptExternalWorktree({ ...h.context(), repoPath: h.repo, path });
    // Its row leaves the path while its administrative directory still owns it: adoption refuses.
    h.registry.workspaces.updatePath(registered.id, join(h.root, "displaced-second"));
    const batch: Array<Record<string, unknown>> = [
      { agent: "worker", task: "kept", [WORKSPACE_FIELD]: valid },
      { agent: "worker", task: "unadoptable", [WORKSPACE_FIELD]: path },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result?.block).toBe(true);
    // The registration of the first entry happened before the refusal, so the block must say so
    // instead of claiming that nothing was created.
    expect(result?.reason).toContain(valid);
    expect(result?.reason).toContain("stays registered");
    expect(result?.reason).not.toMatch(/nothing was created/);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(await childOf(session.id)).toHaveLength(0);
    const externals = h.registry.workspaces.list({ provenance: "external" });
    expect(externals.filter((workspace) => workspace.path === valid)).toHaveLength(1);
    expect(externals.filter((workspace) => workspace.path === path)).toHaveLength(0);
  });

  it("prepares the child when the session's repository snapshot is stale", async () => {
    const path = await unmanagedWorktree("stale-snapshot");
    // Only the session-start snapshot is stale: the registry row of the repository is correct.
    const stale: RuntimeRepository = { ...repository, primaryPath: join(h.root, "gone-primary") };
    const input: Record<string, unknown> = {
      agent: "worker",
      task: "implement",
      [WORKSPACE_FIELD]: path,
    };

    const result = await interceptDelegation({
      state: state({ repository: stale }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    const externals = h.registry.workspaces.list({ provenance: "external" });
    expect(externals).toHaveLength(1);
    const external = externals[0];
    if (external === undefined) throw new Error("expected the external worktree to be registered");
    expect(external.path).toBe(path);
    const children = await childOf(external.id);
    const child = children[0];
    if (child === undefined) throw new Error("expected one child workspace");
    expect(input[WORKSPACE_FIELD]).toBe(child.path);
    expect(existsSync(child.path)).toBe(true);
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

    const refusal = await blockerCodes(
      removeWorkspace({ ...h.context(), workspaceId: external.id, discardDirty: true }),
    );
    expect(refusal).toContain("provenance:external");
    expect(existsSync(external.path)).toBe(true);
  });

  it("registers the external parent with its recorded identity, not only a row count", async () => {
    const path = await unmanagedWorktree("named-parent");
    const input: Record<string, unknown> = {
      agent: "worker",
      task: "implement",
      [WORKSPACE_FIELD]: path,
    };

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result).toBeNull();
    const externals = h.registry.workspaces.list({ provenance: "external" });
    expect(externals).toHaveLength(1);
    const external = externals[0];
    if (external === undefined) throw new Error("expected the external worktree to be registered");
    expect(external.path).toBe(path);
    expect(external.displayName).toBe("named-parent");
    expect(external.namingSource).toBe("manual");
    expect(external.lifecycle).toBe("active");
    expect(external.creationState).toBe("created");
    expect(external.kind).toBe("root");
    expect(external.repositoryId).toBe(repository.id);
    const children = await childOf(external.id);
    const child = children[0];
    if (child === undefined) throw new Error("expected one child workspace");
    expect(getDelegation(child.id)?.parentWorkspaceId).toBe(external.id);
    expect(input[WORKSPACE_FIELD]).toBe(child.path);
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
    expect(result?.reason).not.toContain("switch");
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
    // The bound is read before anything is written: the blocked batch leaves no child behind.
    expect(await childOf(crowded.id)).toHaveLength(0);
  });

  it("ignores a configured blocked policy for verify in a mixed batch", async () => {
    await h.cleanup();
    await setupParent({
      patch: {
        strict: false,
        rolePolicies: { verify: "blocked" },
        retention: { maxConcurrentChildren: 1, keepChangesets: true },
      },
    });
    const verifyEntry = { agent: "verify", task: "verify the change" };
    const batch: Record<string, unknown>[] = [verifyEntry, { agent: "worker", task: "implement" }];

    const result = await interceptDelegation({
      state: state({ strict: false }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toBeNull();
    expect(batch[0]).toEqual(verifyEntry);
    expect(batch[0]?.[WORKSPACE_FIELD]).toBeUndefined();
    expect(batch[1]?.[WORKSPACE_FIELD]).toBeDefined();
    const children = await childOf(session.id);
    expect(children).toHaveLength(1);
    expect(children[0]?.kind).toBe("worker");
    const records = h.registry.delegations.list();
    expect(records).toHaveLength(1);
    expect(records[0]?.role).toBe("worker");
  });

  it("still isolates the worker in a mixed batch in strict mode when verify is configured blocked", async () => {
    await h.cleanup();
    await setupParent({
      patch: {
        strict: true,
        rolePolicies: { verify: "blocked" },
        retention: { maxConcurrentChildren: 1, keepChangesets: true },
      },
    });
    const verifyEntry = { agent: "verify", task: "verify the change" };
    const batch: Record<string, unknown>[] = [verifyEntry, { agent: "worker", task: "implement" }];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toBeNull();
    expect(batch[0]).toEqual(verifyEntry);
    expect(batch[1]?.[WORKSPACE_FIELD]).toBeDefined();
    const children = await childOf(session.id);
    expect(children).toHaveLength(1);
    expect(children[0]?.kind).toBe("worker");
    const records = h.registry.delegations.list();
    expect(records).toHaveLength(1);
    expect(records[0]?.role).toBe("worker");
  });

  it("still blocks a managed worker whose policy is blocked in strict mode, creating nothing", async () => {
    await h.cleanup();
    await setupParent({
      patch: {
        strict: true,
        rolePolicies: { worker: "blocked" },
        retention: { maxConcurrentChildren: 1, keepChangesets: true },
      },
    });
    const batch = [
      { agent: "verify", task: "verify the change" },
      { agent: "worker", task: "implement" },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("role worker has no isolation policy");
    // Nothing is prepared for a batch that never runs: no child worktree and no delegation row.
    expect(await childOf(session.id)).toHaveLength(0);
    expect(h.registry.delegations.list()).toHaveLength(0);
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
    // Only a retained result is resumed: capture one and end the attempt, as a completion does.
    await writeFile(join(child.path, "worker.ts"), "worker source\n");
    await retainWorkerResult({
      registry: h.registry,
      config: h.config,
      childWorkspaceId: child.id,
      stateDir: h.stateDir,
      lockDir: h.stateDir,
    });
    h.registry.delegations.setExecutionStatus(delegation.id, "succeeded");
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
    expect(result?.reason).toBe(primaryCheckoutReason("main"));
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

describe("delegation child capacity", () => {
  /** A fresh fixture whose configured child bound is `limit`. */
  async function crowded(limit: number): Promise<void> {
    await h.cleanup();
    await setupParent({
      patch: { retention: { maxConcurrentChildren: limit, keepChangesets: true } },
    });
  }

  it("creates nothing when a strict batch would exceed the child bound", async () => {
    await crowded(1);
    const externalPath = await unmanagedWorktree("over-capacity");
    const recordsBefore = h.registry.workspaces.list();
    const journalBefore = h.registry.journal.list();
    const bytesBefore = registryBytes();
    const worktreesBefore = await worktreeList();
    const batch: Array<Record<string, unknown>> = [
      { agent: "worker", task: "first" },
      { agent: "worker", task: "second" },
      { agent: "worker", task: "external", [WORKSPACE_FIELD]: externalPath },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toMatch(/configured bound of 1/);
    expect(result?.reason).toContain(session.path);
    expect(result?.reason).not.toContain(externalPath);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(await childOf(session.id)).toHaveLength(0);
    // The entry that would stay within another parent's own bound is not registered either.
    expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(recordsBefore);
    expect(h.registry.journal.list()).toEqual(journalBefore);
    expect(registryBytes()).toBe(bytesBefore);
    expect(await worktreeList()).toBe(worktreesBefore);
    expect(existsSync(externalPath)).toBe(true);
    expect(batch[2]?.[WORKSPACE_FIELD]).toBe(externalPath);
  });

  it("prepares exactly the entries the bound allows outside strict mode", async () => {
    await crowded(1);
    const externalPath = await unmanagedWorktree("capacity-run");
    const notices: string[] = [];
    const batch: Array<Record<string, unknown>> = [
      { agent: "worker", task: "first" },
      { agent: "worker", task: "second" },
      { agent: "worker", task: "external", [WORKSPACE_FIELD]: externalPath },
    ];

    const result = await interceptDelegation({
      state: state({ strict: false }),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
      report: (notice) => notices.push(notice.message),
    });

    expect(result).toBeNull();
    // The first entry of the crowded parent is prepared and points at its own child.
    const firstChild = batch[0]?.[WORKSPACE_FIELD];
    expect(firstChild).toBeTypeOf("string");
    expect(firstChild).not.toBe(session.path);
    expect(existsSync(String(firstChild))).toBe(true);
    // Every entry past the bound runs exactly as the model wrote it.
    expect(batch[1]).toEqual({ agent: "worker", task: "second" });
    // A different parent keeps its own bound, so its entry is prepared.
    const externalChild = batch[2]?.[WORKSPACE_FIELD];
    expect(externalChild).toBeTypeOf("string");
    expect(externalChild).not.toBe(externalPath);
    expect(h.registry.workspaces.list({ provenance: "external" }).map((w) => w.path)).toEqual([
      externalPath,
    ]);
    expect(h.registry.delegations.list()).toHaveLength(2);
    expect(notices.join("\n")).toMatch(/configured bound of 1/);
  });

  it("prepares a batch of exactly the bound normally", async () => {
    await crowded(2);
    const batch: Array<Record<string, unknown>> = [
      { agent: "worker", task: "one" },
      { agent: "worker", task: "two" },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result).toBeNull();
    const children = await childOf(session.id);
    expect(children).toHaveLength(2);
    expect([batch[0]?.[WORKSPACE_FIELD], batch[1]?.[WORKSPACE_FIELD]].sort()).toEqual(
      children.map((child) => child.path).sort(),
    );
    expect(h.registry.delegations.list()).toHaveLength(2);
  });

  it("counts the bound per parent when one parent of the batch overflows", async () => {
    await crowded(1);
    const first = await createRootWorkspace({ ...h.context(), name: "crowded" });
    const second = await createRootWorkspace({ ...h.context(), name: "roomy" });
    const recordsBefore = h.registry.workspaces.list();
    const bytesBefore = registryBytes();
    const worktreesBefore = await worktreeList();
    const batch: Array<Record<string, unknown>> = [
      { agent: "worker", task: "first", [WORKSPACE_FIELD]: first.path },
      { agent: "worker", task: "second", [WORKSPACE_FIELD]: first.path },
      { agent: "worker", task: "third", [WORKSPACE_FIELD]: second.path },
    ];

    const result = await interceptDelegation({
      state: state(),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: batch,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(first.path);
    expect(result?.reason).not.toContain(second.path);
    expect(await childOf(first.id)).toHaveLength(0);
    expect(await childOf(second.id)).toHaveLength(0);
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(h.registry.workspaces.list()).toEqual(recordsBefore);
    expect(registryBytes()).toBe(bytesBefore);
    expect(await worktreeList()).toBe(worktreesBefore);
  });
});

describe("delegation parent that is not a directory", () => {
  it.each([true, false])(
    "refuses a bound session worktree replaced by a file (strict: %s)",
    async (strict) => {
      const path = await unmanagedWorktree(`bound-file-${strict}`);
      await replaceWithFile(path);
      const recordsBefore = h.registry.workspaces.list();
      const bytesBefore = registryBytes();
      const worktreesBefore = await worktreeList();
      const notices: string[] = [];
      const input: Record<string, unknown> = { agent: "worker", task: "implement" };

      const result = await interceptDelegation({
        state: unmanagedState(path, { strict }),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: input,
        report: (notice) => notices.push(notice.message),
      });

      if (strict) {
        expect(result?.block).toBe(true);
        expect(result?.reason).toContain(path);
        expect(result?.reason).toMatch(/not a directory/);
      } else {
        expect(result).toBeNull();
        expect(notices.join("\n")).toContain(path);
        expect(notices.join("\n")).toMatch(/not a directory/);
      }
      expect(input).toEqual({ agent: "worker", task: "implement" });
      expect(h.registry.delegations.list()).toHaveLength(0);
      expect(h.registry.workspaces.list()).toEqual(recordsBefore);
      expect(registryBytes()).toBe(bytesBefore);
      expect(await worktreeList()).toBe(worktreesBefore);
    },
  );

  it.each([
    [true, 0],
    [true, 1],
    [false, 0],
    [false, 1],
  ])(
    "refuses a bound session worktree replaced by a file beside a valid entry (strict: %s, order: %s)",
    async (strict, order) => {
      const broken = await unmanagedWorktree(`bound-mixed-${strict}-${order}`);
      const valid = await unmanagedWorktree(`bound-valid-${strict}-${order}`);
      await replaceWithFile(broken);
      const recordsBefore = h.registry.workspaces.list();
      const bytesBefore = registryBytes();
      const worktreesBefore = await worktreeList();
      const notices: string[] = [];
      const brokenEntry: Record<string, unknown> = { agent: "worker", task: "broken" };
      const validEntry: Record<string, unknown> = {
        agent: "worker",
        task: "valid",
        [WORKSPACE_FIELD]: valid,
      };
      const batch = order === 0 ? [brokenEntry, validEntry] : [validEntry, brokenEntry];

      const result = await interceptDelegation({
        state: unmanagedState(broken, { strict }),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: batch,
        report: (notice) => notices.push(notice.message),
      });

      if (strict) {
        expect(result?.block).toBe(true);
        expect(result?.reason).toContain(broken);
        // Nothing is created before the refusal, not even for the entry that could be prepared.
        expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
        expect(h.registry.delegations.list()).toHaveLength(0);
        expect(h.registry.workspaces.list()).toEqual(recordsBefore);
        expect(registryBytes()).toBe(bytesBefore);
        expect(await worktreeList()).toBe(worktreesBefore);
      } else {
        expect(result).toBeNull();
        expect(notices.join("\n")).toContain(broken);
        expect(h.registry.workspaces.list({ provenance: "external" }).map((w) => w.path)).toEqual([
          valid,
        ]);
        expect(h.registry.delegations.list()).toHaveLength(1);
      }
      expect(brokenEntry).toEqual({ agent: "worker", task: "broken" });
    },
  );

  it.each([true, false])(
    "never lets a managed bound parent replaced by a file escape as an exception (strict: %s)",
    async (strict) => {
      await replaceWithFile(session.path);
      const bytesBefore = registryBytes();
      const worktreesBefore = await worktreeList();
      const input: Record<string, unknown> = { agent: "worker", task: "implement" };

      const result = await interceptDelegation({
        state: state({ strict }),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: input,
      });

      // A bound managed workspace that is not live keeps failing closed in both modes.
      expect(result?.block).toBe(true);
      expect(input).toEqual({ agent: "worker", task: "implement" });
      expect(h.registry.delegations.list()).toHaveLength(0);
      expect(registryBytes()).toBe(bytesBefore);
      expect(await worktreeList()).toBe(worktreesBefore);
    },
  );

  it.each([
    [true, 0],
    [true, 1],
    [false, 0],
    [false, 1],
  ])(
    "never lets a managed bound parent replaced by a file escape as an exception (strict: %s, order: %s)",
    async (strict, order) => {
      const valid = await unmanagedWorktree(`managed-valid-${strict}-${order}`);
      await replaceWithFile(session.path);
      const bytesBefore = registryBytes();
      const worktreesBefore = await worktreeList();
      const brokenEntry: Record<string, unknown> = { agent: "worker", task: "broken" };
      const validEntry: Record<string, unknown> = {
        agent: "worker",
        task: "valid",
        [WORKSPACE_FIELD]: valid,
      };
      const batch = order === 0 ? [brokenEntry, validEntry] : [validEntry, brokenEntry];

      const result = await interceptDelegation({
        state: state({ strict }),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: batch,
      });

      // A bound managed workspace that is not live keeps failing closed in both modes.
      expect(result?.block).toBe(true);
      expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
      expect(h.registry.delegations.list()).toHaveLength(0);
      expect(registryBytes()).toBe(bytesBefore);
      expect(await worktreeList()).toBe(worktreesBefore);
    },
  );

  it.each([true, false])(
    "refuses a named parent worktree replaced by a file (strict: %s)",
    async (strict) => {
      const path = await unmanagedWorktree(`named-file-${strict}`);
      await replaceWithFile(path);
      const recordsBefore = h.registry.workspaces.list();
      const bytesBefore = registryBytes();
      const worktreesBefore = await worktreeList();
      const notices: string[] = [];
      const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: path };

      const result = await interceptDelegation({
        state: state({ strict }),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: input,
        report: (notice) => notices.push(notice.message),
      });

      if (strict) {
        expect(result?.block).toBe(true);
        expect(result?.reason).toContain(path);
        expect(result?.reason).toMatch(/not a directory/);
      } else {
        expect(result).toBeNull();
        expect(notices.join("\n")).toContain(path);
      }
      expect(input[WORKSPACE_FIELD]).toBe(path);
      expect(h.registry.delegations.list()).toHaveLength(0);
      expect(h.registry.workspaces.list()).toEqual(recordsBefore);
      expect(registryBytes()).toBe(bytesBefore);
      expect(await worktreeList()).toBe(worktreesBefore);
    },
  );

  it.each([true, false])(
    "refuses a named parent worktree whose ancestor is a file (strict: %s)",
    async (strict) => {
      const ancestor = join(h.root, `ancestor-${strict}`);
      await mkdir(ancestor);
      const path = await unmanagedWorktree(`ancestor-${strict}/worktree`);
      await replaceWithFile(ancestor);
      const bytesBefore = registryBytes();
      const worktreesBefore = await worktreeList();
      const notices: string[] = [];
      const input: Record<string, unknown> = { agent: "worker", [WORKSPACE_FIELD]: path };

      const result = await interceptDelegation({
        state: state({ strict }),
        toolName: GENTLE_SHELL_RUN_TOOL,
        toolInput: input,
        report: (notice) => notices.push(notice.message),
      });

      expect(result === null || result.block).toBe(true);
      expect(result === null ? notices.join("\n") : result.reason).toContain(path);
      expect(input[WORKSPACE_FIELD]).toBe(path);
      expect(h.registry.workspaces.list({ provenance: "external" })).toHaveLength(0);
      expect(h.registry.delegations.list()).toHaveLength(0);
      expect(registryBytes()).toBe(bytesBefore);
      expect(await worktreeList()).toBe(worktreesBefore);
    },
  );

  it("refuses a bound session worktree whose ancestor is a file", async () => {
    const ancestor = join(h.root, "bound-ancestor");
    await mkdir(ancestor);
    const path = await unmanagedWorktree("bound-ancestor/worktree");
    await replaceWithFile(ancestor);
    const bytesBefore = registryBytes();
    const input: Record<string, unknown> = { agent: "worker", task: "implement" };

    const result = await interceptDelegation({
      state: unmanagedState(path),
      toolName: GENTLE_SHELL_RUN_TOOL,
      toolInput: input,
    });

    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(path);
    expect(input).toEqual({ agent: "worker", task: "implement" });
    expect(h.registry.delegations.list()).toHaveLength(0);
    expect(registryBytes()).toBe(bytesBefore);
  });
});
