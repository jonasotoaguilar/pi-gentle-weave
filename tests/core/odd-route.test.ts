import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveRepository } from "../../lib/git/index.ts";
import { createOrReuseOddWorkspace, createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { routeOddWrite } from "../../lib/odd-route.ts";
import { acquireLease, getLease, processStartMarker } from "../../lib/registry/index.ts";
import type { RuntimeState } from "../../lib/runtime.ts";
import { createFakePi, createStubAdapter, runtimeState } from "../pi/fake.ts";
import { commitAll, git } from "./git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "./lifecycle/helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

async function repository() {
  const info = await resolveRepository(h.repo);
  const record = h.registry.repositories.upsert({
    commonDir: info.commonDir,
    primaryPath: info.primaryPath,
  });
  return {
    id: record.id,
    commonDir: record.commonDir,
    topLevel: info.topLevel,
    primaryPath: record.primaryPath,
  };
}

async function primaryState(
  extra: { config?: RuntimeState["config"] } = {},
): Promise<RuntimeState> {
  return runtimeState({
    adapter: createStubAdapter(),
    binding: { kind: "primary", primaryPath: h.repo },
    registry: h.registry,
    repository: await repository(),
    config: extra.config ?? h.config,
    stateDir: h.stateDir,
    sessionId: "session-1",
  });
}

function host() {
  return createFakePi();
}

const realWrite = async (input: { path: string; content?: string }) => {
  await mkdir(dirname(input.path), { recursive: true });
  await writeFile(input.path, input.content ?? "content\n");
};

describe("routeOddWrite from the primary checkout", () => {
  it("rule 1: creates the ODD workspace, rewrites in place, records created pendingMove and note; the real write lands in the worktree and primary stays clean", async () => {
    const state = await primaryState();
    const pi = host();
    const input: Record<string, unknown> = {
      path: "odd/tasks/my-feature.md",
      content: "# My feature\n",
    };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-1",
      cwd: h.repo,
      host: pi,
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    const workspace = h.registry.workspaces.list()[0];
    if (!workspace) throw new Error("workspace was not created");
    expect(workspace.primaryOdd).toEqual({ path: "odd/tasks/my-feature.md", aliases: [] });
    expect(workspace.branch).toBe("feat/my-feature");
    expect(input.path).toBe(join(workspace.path, "odd/tasks/my-feature.md"));
    // The session is not moved: the worktree joins its workspaces instead.
    expect(state.pendingMove).toBeNull();
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(workspace.id);
    // A created workspace is announced by the extension as a custom message, not as a tool note.
    expect(state.toolNotes.get("call-1")).toBeUndefined();
    const note = result && "note" in result ? (result.note ?? "") : "";
    expect(note).toContain(join(workspace.path, "odd/tasks/my-feature.md"));
    expect(note).toContain("my-feature");
    expect(note).toContain("ODD worktree created at");
    expect(note).toContain("work on the ODD in that worktree");
    expect(state.leases.has(workspace.id)).toBe(true);
    expect(getLease(workspace.id, { dbPath: h.registry.dbPath })?.ownerSessionId).toBe("session-1");

    await realWrite(input as { path: string; content?: string });
    expect(await readFile(join(workspace.path, "odd/tasks/my-feature.md"), "utf8")).toBe(
      "# My feature\n",
    );
    expect(await git(h.repo, ["status", "--porcelain"])).toBe("");
  });

  it("rule 1: uses a conventional branch inferred from the ODD content while the workspace keeps the ODD slug", async () => {
    const state = await primaryState();
    const input: Record<string, unknown> = {
      path: "odd/tasks/checkout-flow.md",
      content: "# Fix checkout crash\n",
    };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-1-fix",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    const workspace = h.registry.workspaces.list()[0];
    expect(workspace?.displayName).toBe("checkout-flow");
    expect(workspace?.branch).toBe("fix/checkout-flow");
    expect(input.path).toBe(join(workspace?.path ?? "", "odd/tasks/checkout-flow.md"));
  });

  it("rule 2: redirects an owned ODD edit to its existing workspace with kind resume", async () => {
    const created = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/owned.md" }));
    const state = await primaryState();
    const pi = host();
    const input: Record<string, unknown> = {
      path: "odd/tasks/owned.md",
      edits: [{ oldText: "a", newText: "b" }],
    };

    const result = await routeOddWrite({
      state,
      toolName: "edit",
      toolInput: input,
      toolCallId: "call-2",
      cwd: h.repo,
      host: pi,
    });

    expect(result?.handled).toBe(true);
    expect(created.created).toBe(true);
    expect(input.path).toBe(join(created.workspace.path, "odd/tasks/owned.md"));
    // The session is not moved: the worktree joins its workspaces instead.
    expect(state.pendingMove).toBeNull();
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      created.workspace.id,
    );
    expect(h.registry.workspaces.list()).toHaveLength(1);
  });

  it("rule 2: restores an archived owner's ODD worktree on demand and redirects the write there", async () => {
    const created = await createOrReuseOddWorkspace(
      h.context({ oddPath: "odd/tasks/archived-odd.md" }),
    );
    h.registry.workspaces.setLifecycle(created.workspace.id, "archived");
    const state = await primaryState();
    const input: Record<string, unknown> = { path: "odd/tasks/archived-odd.md", content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-3",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    expect(input.path).toBe(join(created.workspace.path, "odd/tasks/archived-odd.md"));
    const restored = h.registry.workspaces.get(created.workspace.id);
    expect(restored?.lifecycle).toBe("active");
    expect(state.leases.has(created.workspace.id)).toBe(true);
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      created.workspace.id,
    );
    expect(state.pendingMove).toBeNull();
  });

  it("rule 3: a write by absolute path into a managed root records enter without rewriting", async () => {
    const workspace = await createRootWorkspace({ ...h.context(), name: "owned-work" });
    const state = await primaryState();
    const target = join(workspace.path, "src", "file.ts");
    const input: Record<string, unknown> = { path: target, content: "export {};\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-4",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(input.path).toBe(target);
    // The session is not moved: the worktree joins its workspaces instead.
    expect(state.pendingMove).toBeNull();
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(workspace.id);
    // No redirect happened, so no note is emitted; the workspace gets a writer lease.
    expect(state.toolNotes.get("call-4")).toBeUndefined();
    expect(state.leases.has(workspace.id)).toBe(true);
    expect(getLease(workspace.id, { dbPath: h.registry.dbPath })?.ownerSessionId).toBe("session-1");
  });

  it("rule 3: restores an archived managed workspace on demand, takes the lease and records enter", async () => {
    const workspace = await createRootWorkspace({ ...h.context(), name: "archived-work" });
    h.registry.workspaces.setLifecycle(workspace.id, "archived");
    const state = await primaryState();
    const target = join(workspace.path, "src", "file.ts");
    const input: Record<string, unknown> = { path: target, content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-archived-enter",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    expect(result && "kind" in result ? result.kind : undefined).toBe("enter");
    expect(input.path).toBe(target);
    expect(h.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
    expect(state.leases.has(workspace.id)).toBe(true);
  });

  it("rule 3: blocks a write into a managed workspace leased by another live session", async () => {
    const workspace = await createRootWorkspace({ ...h.context(), name: "busy-work" });
    acquireLease(
      workspace.id,
      {
        sessionId: "holder-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: h.registry.dbPath },
    );
    const state = await primaryState();
    const target = join(workspace.path, "src", "file.ts");
    const input: Record<string, unknown> = { path: target, content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-busy-enter",
      cwd: h.repo,
      host: host(),
    });

    expect(result).toMatchObject({ handled: true, block: true });
    if (result?.handled && result.block) {
      expect(result.reason).toContain("holder-session");
      expect(result.reason).toContain("being worked in another session");
      expect(result.reason).not.toMatch(/\/workspace/);
    }
    expect(state.leases.has(workspace.id)).toBe(false);
  });

  it("rule 5: blocks when the target lease is held by another live session, naming the holder and never rewriting", async () => {
    const created = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/leased.md" }));
    acquireLease(
      created.workspace.id,
      {
        sessionId: "other-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: h.registry.dbPath },
    );
    const state = await primaryState();
    const pi = host();
    const input: Record<string, unknown> = { path: "odd/tasks/leased.md", content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-5",
      cwd: h.repo,
      host: pi,
    });

    expect(result).toMatchObject({ handled: true, block: true });
    if (result?.handled && result.block) {
      expect(result.reason).toContain("other-session");
      expect(result.reason).toContain("being worked in another session");
    }
    expect(input.path).toBe("odd/tasks/leased.md");
    expect(state.pendingMove).toBeNull();
    expect(pi.entries).toEqual([]);
  });

  it("rule 5b: an unverifiable lease owner is reported as unverified, never as another live session", async () => {
    const created = await createOrReuseOddWorkspace(
      h.context({ oddPath: "odd/tasks/unverified.md" }),
    );
    acquireLease(
      created.workspace.id,
      { sessionId: "stale-session", pid: process.pid, startMarker: "stale-marker" },
      { dbPath: h.registry.dbPath },
    );
    const state = await primaryState();
    const pi = host();
    const input: Record<string, unknown> = { path: "odd/tasks/unverified.md", content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-5b",
      cwd: h.repo,
      host: pi,
    });

    expect(result).toMatchObject({ handled: true, block: true });
    if (result?.handled && result.block) {
      expect(result.reason).toContain("stale-session");
      expect(result.reason).toContain("cannot be verified");
      expect(result.reason).not.toContain("being worked in another session");
    }
  });

  it("rule 6: registration happens once per workspace root per session, before the rewrite", async () => {
    const state = await primaryState();
    const pi = host();
    const seenPaths: unknown[] = [];
    const input: Record<string, unknown> = { path: "odd/tasks/reg-odd.md", content: "x\n" };
    const observingHost = {
      appendEntry(type: string, data: unknown) {
        seenPaths.push(input.path);
        pi.appendEntry?.(type, data);
      },
      emit(name: string, data: unknown) {
        pi.emit?.(name, data);
      },
    };

    const first = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-6a",
      cwd: h.repo,
      host: observingHost,
    });
    const workspace = h.registry.workspaces.list()[0];
    if (!workspace) throw new Error("workspace was not created");
    expect(first?.handled && !first.block ? first.registrationErrors : ["bad"]).toEqual([]);
    expect(seenPaths).toEqual(["odd/tasks/reg-odd.md"]);
    expect(pi.entries).toHaveLength(1);
    expect(pi.entries[0]).toEqual({
      type: "gentle-pi.session-worktree/v1",
      data: {
        sessionId: "session-1",
        root: workspace.path,
        evidence: "pi-workspaces",
      },
    });
    expect(pi.emitted).toEqual([
      { name: "gentle-pi:session-worktree-changed", data: { sessionId: "session-1" } },
    ]);
    expect(state.registeredRoots.has(workspace.path)).toBe(true);

    const secondInput: Record<string, unknown> = {
      path: "odd/tasks/reg-odd.md",
      content: "y\n",
    };
    await routeOddWrite({
      state,
      toolName: "write",
      toolInput: secondInput,
      toolCallId: "call-6b",
      cwd: h.repo,
      host: observingHost,
    });
    expect(pi.entries).toHaveLength(1);
    expect(pi.emitted).toHaveLength(1);
  });

  it("rule 6: registration failures are swallowed and recorded in the result", async () => {
    const state = await primaryState();
    const failingHost = {
      appendEntry() {
        throw new Error("registry boom");
      },
      emit() {},
    };
    const input: Record<string, unknown> = { path: "odd/tasks/fail-reg.md", content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-6c",
      cwd: h.repo,
      host: failingHost,
    });

    expect(result?.handled).toBe(true);
    if (result?.handled && !result.block) {
      expect(result.registrationErrors).toHaveLength(1);
      expect(result.registrationErrors[0]).toContain("registry boom");
    }
    const workspace = h.registry.workspaces.list()[0];
    expect(input.path).toBe(join(workspace?.path ?? "", "odd/tasks/fail-reg.md"));
    expect(state.pendingMove).toBeNull();
  });

  it("rule 9: a creation failure blocks with the cause, does not rewrite and never throws", async () => {
    await git(h.repo, ["branch", "feat/my-feature"]);
    const state = await primaryState();
    const input: Record<string, unknown> = { path: "odd/tasks/my-feature.md", content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-9",
      cwd: h.repo,
      host: host(),
    });

    expect(result).toMatchObject({ handled: true, block: true });
    if (result?.handled && result.block) {
      expect(result.reason).toContain("branch already exists: feat/my-feature");
    }
    expect(input.path).toBe("odd/tasks/my-feature.md");
    expect(state.pendingMove).toBeNull();
    expect(h.registry.workspaces.list()).toHaveLength(0);
  });
});

describe("routeOddWrite in a bound home workspace", () => {
  it("rule 4: an ODD owned by the home workspace (incl. alias) is untouched", async () => {
    const home = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/home-odd.md" }));
    h.registry.workspaces.setOdd(home.workspace.id, {
      primaryOdd: { path: "odd/tasks/home-odd.md", aliases: ["odd/tasks/alias.md"] },
      activeOdd: "odd/tasks/home-odd.md",
    });
    const repo = await repository();
    const homeRecord = h.registry.workspaces.get(home.workspace.id) ?? home.workspace;
    const state = runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "managed", workspace: homeRecord },
      registry: h.registry,
      repository: repo,
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
      leases: new Map([[home.workspace.id, 1]]),
    });

    for (const path of ["odd/tasks/home-odd.md", "odd/tasks/alias.md"]) {
      const input: Record<string, unknown> = { path, content: "x\n" };
      const result = await routeOddWrite({
        state,
        toolName: "write",
        toolInput: input,
        toolCallId: `call-${path}`,
        cwd: home.workspace.path,
        host: host(),
      });
      expect(result).toBeUndefined();
      expect(input.path).toBe(path);
    }
    expect(state.pendingMove).toBeNull();
    expect(h.registry.workspaces.list()).toHaveLength(1);
  });

  it("rule 4: a new ODD created in the home creates a workspace from the default branch and records created", async () => {
    const home = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/home-odd.md" }));
    const mainHead = (await git(h.repo, ["rev-parse", "refs/heads/main"])).trim();
    const repo = await repository();
    const state = runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "managed", workspace: home.workspace },
      registry: h.registry,
      repository: repo,
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
      leases: new Map([[home.workspace.id, 1]]),
    });
    const input: Record<string, unknown> = { path: "odd/tasks/next-odd.md", content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-created-home",
      cwd: home.workspace.path,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    const created = h.registry.workspaces
      .list()
      .find((workspace) => workspace.id !== home.workspace.id);
    if (!created) throw new Error("second workspace was not created");
    expect(created.baseRevision).toBe(mainHead);
    expect(input.path).toBe(join(created.path, "odd/tasks/next-odd.md"));
    // The session is not moved: the worktree joins its workspaces instead.
    expect(state.pendingMove).toBeNull();
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(created.id);
  });

  it("rule 4: an ODD owned by another workspace written inside it takes an extra lease, registers and does not move", async () => {
    const home = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/home-odd.md" }));
    const other = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/other-odd.md" }));
    const repo = await repository();
    const state = runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "managed", workspace: home.workspace },
      registry: h.registry,
      repository: repo,
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
      leases: new Map([[home.workspace.id, 1]]),
    });
    const pi = host();
    const target = join(other.workspace.path, "odd/tasks/other-odd.md");
    const input: Record<string, unknown> = { path: target, content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-other",
      cwd: home.workspace.path,
      host: pi,
    });

    expect(result?.handled).toBe(true);
    expect(input.path).toBe(target);
    expect(state.pendingMove).toBeNull();
    expect(state.leases.has(other.workspace.id)).toBe(true);
    expect(getLease(other.workspace.id, { dbPath: h.registry.dbPath })?.ownerSessionId).toBe(
      "session-1",
    );
    expect(pi.entries).toHaveLength(1);
    expect(pi.entries[0]?.data).toMatchObject({ root: other.workspace.path });
    expect(state.toolNotes.get("call-other")).toBeUndefined();
  });

  it("rule 4: a non-ODD write by absolute path into another managed workspace takes a lease and registers without a note", async () => {
    const home = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/home-odd.md" }));
    const other = await createRootWorkspace({ ...h.context(), name: "other-work" });
    const repo = await repository();
    const state = runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "managed", workspace: home.workspace },
      registry: h.registry,
      repository: repo,
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
      leases: new Map([[home.workspace.id, 1]]),
    });
    const pi = host();
    const target = join(other.path, "src", "file.ts");
    const input: Record<string, unknown> = { path: target, content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-other-file",
      cwd: home.workspace.path,
      host: pi,
    });

    expect(result?.handled).toBe(true);
    expect(input.path).toBe(target);
    expect(state.leases.has(other.id)).toBe(true);
    expect(getLease(other.id, { dbPath: h.registry.dbPath })?.ownerSessionId).toBe("session-1");
    expect(pi.entries).toHaveLength(1);
    expect(pi.entries[0]?.data).toMatchObject({ root: other.path });
    expect(state.toolNotes.get("call-other-file")).toBeUndefined();
  });

  it("rule 4: an archived workspace written from home is restored on demand and takes a lease", async () => {
    const home = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/home-odd.md" }));
    const other = await createRootWorkspace({ ...h.context(), name: "gone-work" });
    h.registry.workspaces.setLifecycle(other.id, "archived");
    const repo = await repository();
    const state = runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "managed", workspace: home.workspace },
      registry: h.registry,
      repository: repo,
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
      leases: new Map([[home.workspace.id, 1]]),
    });
    const target = join(other.path, "src", "file.ts");
    const input: Record<string, unknown> = { path: target, content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-gone-file",
      cwd: home.workspace.path,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    expect(input.path).toBe(target);
    expect(h.registry.workspaces.get(other.id)?.lifecycle).toBe("active");
    expect(state.leases.has(other.id)).toBe(true);
  });

  it("rules 4+5: an ODD owned by another workspace whose lease is live-held blocks naming the holder", async () => {
    const home = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/home-odd.md" }));
    const other = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/other-odd.md" }));
    acquireLease(
      other.workspace.id,
      {
        sessionId: "holder-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: h.registry.dbPath },
    );
    const repo = await repository();
    const state = runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "managed", workspace: home.workspace },
      registry: h.registry,
      repository: repo,
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
      leases: new Map([[home.workspace.id, 1]]),
    });
    const target = join(other.workspace.path, "odd/tasks/other-odd.md");
    const input: Record<string, unknown> = { path: target, content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-other-held",
      cwd: home.workspace.path,
      host: host(),
    });

    expect(result).toMatchObject({ handled: true, block: true });
    if (result?.handled && result.block) {
      expect(result.reason).toContain("holder-session");
      expect(result.reason).toContain("being worked in another session");
    }
    expect(state.leases.has(other.workspace.id)).toBe(false);
    expect(state.pendingMove).toBeNull();
  });
});

describe("routeOddWrite from a missing binding (auto-recovery)", () => {
  async function missingState(
    workspace: Awaited<ReturnType<typeof createOrReuseOddWorkspace>>["workspace"],
  ): Promise<RuntimeState> {
    return runtimeState({
      adapter: createStubAdapter(),
      binding: {
        kind: "missing",
        workspace,
        path: workspace.path,
        reasons: ["its directory no longer exists"],
      },
      registry: h.registry,
      repository: await repository(),
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
    });
  }

  it("missing binding + ODD write under odd/tasks creates a workspace, registers, leases and redirects like primary", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    await rm(gone.workspace.path, { recursive: true, force: true });
    const state = await missingState(gone.workspace);
    const pi = host();
    const input: Record<string, unknown> = {
      path: "odd/tasks/recovered-feature.md",
      content: "# Recovered\n",
    };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-missing-create",
      cwd: h.repo,
      host: pi,
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    const created = h.registry.workspaces
      .list()
      .find((workspace) => workspace.id !== gone.workspace.id);
    if (!created) throw new Error("auto-recovery created no workspace");
    expect(created.primaryOdd).toEqual({ path: "odd/tasks/recovered-feature.md", aliases: [] });
    expect(input.path).toBe(join(created.path, "odd/tasks/recovered-feature.md"));
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(created.id);
    expect(state.leases.has(created.id)).toBe(true);
    expect(state.registeredRoots.has(created.path)).toBe(true);
    expect(pi.entries).toHaveLength(1);
    await realWrite(input as { path: string; content?: string });
    expect(await readFile(join(created.path, "odd/tasks/recovered-feature.md"), "utf8")).toBe(
      "# Recovered\n",
    );
  });

  it("missing binding + write inside the associated workspace restores it on demand and continues there", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    await rm(gone.workspace.path, { recursive: true, force: true });
    const state = await missingState(gone.workspace);
    const target = join(gone.workspace.path, "src", "file.ts");
    const input: Record<string, unknown> = { path: target, content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-missing-restore",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    expect(input.path).toBe(target);
    expect(existsSync(gone.workspace.path)).toBe(true);
    expect(h.registry.workspaces.get(gone.workspace.id)?.lifecycle).toBe("active");
    expect(state.binding.kind).toBe("managed");
    expect(state.leases.has(gone.workspace.id)).toBe(true);
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      gone.workspace.id,
    );
  });

  it("missing binding + absolute ODD path inside the recorded missing workspace restores it there and creates no new workspace", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    await rm(gone.workspace.path, { recursive: true, force: true });
    const state = await missingState(gone.workspace);
    const target = join(gone.workspace.path, "odd/tasks/new-feature.md");
    const input: Record<string, unknown> = { path: target, content: "# New\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-missing-absolute-odd",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    expect(input.path).toBe(target);
    expect(existsSync(gone.workspace.path)).toBe(true);
    expect(h.registry.workspaces.list()).toHaveLength(1);
    expect(h.registry.workspaces.get(gone.workspace.id)?.lifecycle).toBe("active");
    expect(state.binding.kind).toBe("managed");
    expect(state.leases.has(gone.workspace.id)).toBe(true);
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      gone.workspace.id,
    );
  });

  it("missing binding + bash write inside the recorded missing workspace restores it on demand", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    await rm(gone.workspace.path, { recursive: true, force: true });
    const state = await missingState(gone.workspace);

    const result = await routeOddWrite({
      state,
      toolName: "bash",
      toolInput: { command: `touch "${join(gone.workspace.path, "notes.txt")}"` },
      toolCallId: "call-missing-bash-restore",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    expect(existsSync(gone.workspace.path)).toBe(true);
    expect(h.registry.workspaces.list()).toHaveLength(1);
    expect(h.registry.workspaces.get(gone.workspace.id)?.lifecycle).toBe("active");
    expect(state.binding.kind).toBe("managed");
    expect(state.leases.has(gone.workspace.id)).toBe(true);
  });

  it("missing binding + bash write spanning the missing workspace and the primary checkout is left to the guard", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    await rm(gone.workspace.path, { recursive: true, force: true });
    const state = await missingState(gone.workspace);
    const before = h.registry.workspaces.list();

    const result = await routeOddWrite({
      state,
      toolName: "bash",
      toolInput: {
        command: `touch "${join(gone.workspace.path, "notes.txt")}" && touch "${join(h.repo, "src.ts")}"`,
      },
      toolCallId: "call-missing-bash-mixed",
      cwd: h.repo,
      host: host(),
    });

    expect(result).toBeUndefined();
    expect(existsSync(gone.workspace.path)).toBe(false);
    expect(state.binding.kind).toBe("missing");
    expect(state.leases.size).toBe(0);
    expect(getLease(gone.workspace.id, { dbPath: h.registry.dbPath })).toBeNull();
    expect(h.registry.workspaces.list()).toEqual(before);
  });

  it("missing binding + bash write spanning a longer-named live worktree and the recorded missing workspace restores both and prefers the recorded one", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    const live = await createRootWorkspace({
      ...h.context(),
      name: "a-much-longer-lived-workspace-name",
    });
    expect(live.path.length).toBeGreaterThan(gone.workspace.path.length);
    await rm(gone.workspace.path, { recursive: true, force: true });
    const state = await missingState(gone.workspace);

    const result = await routeOddWrite({
      state,
      toolName: "bash",
      toolInput: {
        command:
          `touch "${join(live.path, "live-notes.txt")}" && ` +
          `echo x > "${join(gone.workspace.path, "notes.txt")}"`,
      },
      toolCallId: "call-missing-bash-multi",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    expect(result && "workspaceId" in result ? result.workspaceId : undefined).toBe(
      gone.workspace.id,
    );
    expect(existsSync(live.path)).toBe(true);
    expect(existsSync(gone.workspace.path)).toBe(true);
    expect(h.registry.workspaces.get(live.id)?.lifecycle).toBe("active");
    expect(h.registry.workspaces.get(gone.workspace.id)?.lifecycle).toBe("active");
    expect(state.binding.kind).toBe("managed");
    expect(state.binding.kind === "managed" ? state.binding.workspace.id : undefined).toBe(
      gone.workspace.id,
    );
    expect(state.leases.has(live.id)).toBe(true);
    expect(state.leases.has(gone.workspace.id)).toBe(true);
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      gone.workspace.id,
    );
  });

  it("missing binding + bash write blocked by another writer on one addressed workspace mutates nothing and retries stay blocked", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    const live = await createRootWorkspace({
      ...h.context(),
      name: "substantially-longer-active-sibling",
    });
    acquireLease(
      live.id,
      {
        sessionId: "other-writer",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: h.registry.dbPath },
    );
    await rm(gone.workspace.path, { recursive: true, force: true });
    const state = await missingState(gone.workspace);
    const command =
      `touch "${join(live.path, "notes.txt")}" && ` +
      `touch "${join(gone.workspace.path, "notes.txt")}"`;

    for (const toolCallId of ["call-missing-bash-blocked-1", "call-missing-bash-blocked-2"]) {
      const result = await routeOddWrite({
        state,
        toolName: "bash",
        toolInput: { command },
        toolCallId,
        cwd: h.repo,
        host: host(),
      });
      expect(result).toMatchObject({ handled: true, block: true });
      if (result?.handled && result.block) {
        expect(result.reason).toContain("other-writer");
      }
      expect(state.binding.kind).toBe("missing");
      expect(existsSync(gone.workspace.path)).toBe(false);
      expect(state.leases.has(gone.workspace.id)).toBe(false);
      expect(state.leases.has(live.id)).toBe(false);
      expect(state.registeredRoots?.has(live.path) ?? false).toBe(false);
      expect(state.registeredRoots?.has(gone.workspace.path) ?? false).toBe(false);
      expect(getLease(live.id, { dbPath: h.registry.dbPath })?.ownerSessionId).toBe("other-writer");
      expect(getLease(gone.workspace.id, { dbPath: h.registry.dbPath })).toBeNull();
    }
  });

  it("missing binding + absolute ODD write blocked by a live same-session-id lease from another process leaves everything unchanged and retries identically", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    await rm(gone.workspace.path, { recursive: true, force: true });
    const foreign = acquireLease(
      gone.workspace.id,
      { sessionId: "session-1", pid: 1, startMarker: processStartMarker(1) },
      { dbPath: h.registry.dbPath },
    );
    const state = await missingState(gone.workspace);
    const before = h.registry.workspaces.list();
    const target = join(gone.workspace.path, "odd/tasks/new-feature.md");
    const route = (toolCallId: string) =>
      routeOddWrite({
        state,
        toolName: "write",
        toolInput: { path: target, content: "# New\n" },
        toolCallId,
        cwd: h.repo,
        host: host(),
      });

    const first = await route("call-missing-foreign-lease-1");
    expect(first).toMatchObject({ handled: true, block: true });
    const retry = await route("call-missing-foreign-lease-2");
    expect(retry).toEqual(first);
    expect(existsSync(gone.workspace.path)).toBe(false);
    expect(h.registry.workspaces.list()).toEqual(before);
    expect(h.registry.workspaces.list()).toHaveLength(1);
    expect(h.registry.journal.list({ operation: "workspace_restore" })).toHaveLength(0);
    expect(state.binding.kind).toBe("missing");
    expect(state.leases.size).toBe(0);
    expect(getLease(gone.workspace.id, { dbPath: h.registry.dbPath })).toEqual(foreign);
  });

  it("does not restore or flip binding for the same saved session leased by a different process", async () => {
    const workspace = await createRootWorkspace(h.context({ name: "recorded" }));
    await rm(workspace.path, { recursive: true, force: true });
    const state = await missingState(workspace);
    const pid = process.ppid;
    expect(pid).not.toBe(process.pid);
    const db = { dbPath: h.registry.dbPath };
    const holder = acquireLease(
      workspace.id,
      { sessionId: state.sessionId, pid, startMarker: processStartMarker(pid) },
      db,
    );
    const rows = h.registry.workspaces.list();
    const journal = h.registry.journal.list({ operation: "workspace_restore" });
    const target = join(workspace.path, "odd/tasks/new-probe.md");
    const route = (toolCallId: string) =>
      routeOddWrite({
        state,
        host: host(),
        cwd: h.repo,
        toolName: "write",
        toolCallId,
        toolInput: { path: target, content: "# Probe\n" },
      });
    const refused = await route("first");
    expect(refused).toMatchObject({ handled: true, block: true });
    expect(state.binding.kind).toBe("missing");
    expect(existsSync(workspace.path)).toBe(false);
    expect(await route("retry")).toEqual(refused);
    expect(state.binding.kind).toBe("missing");
    expect(state.leases.size).toBe(0);
    expect(existsSync(workspace.path)).toBe(false);
    expect(h.registry.workspaces.list()).toEqual(rows);
    expect(h.registry.journal.list({ operation: "workspace_restore" })).toEqual(journal);
    expect(getLease(workspace.id, db)).toEqual(holder);
  });

  it("missing binding + bash write blocked at the gate by a live same-session-id lease from another process mutates nothing", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    await rm(gone.workspace.path, { recursive: true, force: true });
    const foreign = acquireLease(
      gone.workspace.id,
      { sessionId: "session-1", pid: 1, startMarker: processStartMarker(1) },
      { dbPath: h.registry.dbPath },
    );
    const state = await missingState(gone.workspace);
    const before = h.registry.workspaces.list();
    const command = `touch "${join(gone.workspace.path, "notes.txt")}"`;
    const route = (toolCallId: string) =>
      routeOddWrite({
        state,
        toolName: "bash",
        toolInput: { command },
        toolCallId,
        cwd: h.repo,
        host: host(),
      });

    const first = await route("call-missing-bash-foreign-lease-1");
    expect(first).toMatchObject({ handled: true, block: true });
    const retry = await route("call-missing-bash-foreign-lease-2");
    expect(retry).toEqual(first);
    expect(existsSync(gone.workspace.path)).toBe(false);
    expect(h.registry.workspaces.list()).toEqual(before);
    expect(h.registry.journal.list({ operation: "workspace_restore" })).toHaveLength(0);
    expect(state.binding.kind).toBe("missing");
    expect(state.leases.size).toBe(0);
    expect(getLease(gone.workspace.id, { dbPath: h.registry.dbPath })).toEqual(foreign);
  });

  it("missing binding + bash write spanning three addressed workspaces restores all of them", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    const liveA = await createRootWorkspace({ ...h.context(), name: "first-live-sibling" });
    const liveB = await createRootWorkspace({
      ...h.context(),
      name: "a-second-and-longer-live-sibling",
    });
    await rm(gone.workspace.path, { recursive: true, force: true });
    const state = await missingState(gone.workspace);
    const command =
      `touch "${join(liveA.path, "a.txt")}" && ` +
      `touch "${join(gone.workspace.path, "notes.txt")}" && ` +
      `touch "${join(liveB.path, "b.txt")}"`;

    const result = await routeOddWrite({
      state,
      toolName: "bash",
      toolInput: { command },
      toolCallId: "call-missing-bash-multi3",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    expect(result && "workspaceId" in result ? result.workspaceId : undefined).toBe(
      gone.workspace.id,
    );
    for (const workspace of [gone.workspace, liveA, liveB]) {
      expect(existsSync(workspace.path)).toBe(true);
      expect(h.registry.workspaces.get(workspace.id)?.lifecycle).toBe("active");
      expect(state.leases.has(workspace.id)).toBe(true);
    }
    expect(state.binding.kind).toBe("managed");
    expect(state.binding.kind === "managed" ? state.binding.workspace.id : undefined).toBe(
      gone.workspace.id,
    );
    expect(h.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      gone.workspace.id,
    );
  });

  it("missing binding + bash write does not consume the missing workspace when another writer acquires a lease during routing", async () => {
    const missing = await createRootWorkspace(h.context({ name: "recorded" }));
    const live = await createRootWorkspace(h.context({ name: "concurrent-sibling" }));
    await rm(missing.path, { recursive: true, force: true });
    const state = await missingState(missing);
    const command = `touch "${join(missing.path, "a.txt")}" && touch "${join(live.path, "b.txt")}"`;
    const route = (toolCallId: string) =>
      routeOddWrite({
        state,
        toolName: "bash",
        toolInput: { command },
        toolCallId,
        cwd: h.repo,
        host: host(),
      });
    // Deterministic interleaving: a DB trigger queues the concurrent writer's lease on the
    // live workspace inside the very transaction that takes this session's lease on the
    // recorded missing workspace — after the pre-check, before the second target is leased.
    const before = h.registry.workspaces.list();
    const db = new DatabaseSync(h.registry.dbPath);
    try {
      db.exec(
        `CREATE TRIGGER concurrent_writer_on_first_lease AFTER INSERT ON leases ` +
          `WHEN NEW.workspace_id = '${missing.id}' BEGIN ` +
          `INSERT INTO leases (workspace_id, owner_session_id, owner_pid, owner_start_marker, generation, acquired_at, heartbeat_at) ` +
          `VALUES ('${live.id}', 'concurrent-writer', ${process.pid}, '${processStartMarker(process.pid)}', 1, 0, 0); ` +
          `END`,
      );
    } finally {
      db.close();
    }

    const refusal = await route("first");
    const otherLease = getLease(live.id, { dbPath: h.registry.dbPath });
    expect(refusal).toMatchObject({
      block: true,
      reason: expect.stringContaining("concurrent-writer"),
    });
    expect(await route("retry")).toEqual(refusal);
    expect(state.binding.kind).toBe("missing");
    expect(state.leases.size).toBe(0);
    expect(existsSync(missing.path)).toBe(false);
    expect(h.registry.workspaces.list()).toEqual(before);
    expect(getLease(missing.id, { dbPath: h.registry.dbPath })).toBeNull();
    expect(getLease(live.id, { dbPath: h.registry.dbPath })).toEqual(otherLease);
    expect(otherLease?.ownerSessionId).toBe("concurrent-writer");
  });

  it("missing binding + bash write spanning two missing workspaces holds its own lease during the second restore so a concurrent writer cannot take it", async () => {
    const first = await createRootWorkspace(h.context({ name: "first-missing" }));
    const second = await createRootWorkspace(h.context({ name: "second-missing-workspace" }));
    await rm(first.path, { recursive: true, force: true });
    await rm(second.path, { recursive: true, force: true });
    const state = await missingState(first);
    const command = `touch "${join(first.path, "a.txt")}" && touch "${join(second.path, "b.txt")}"`;
    // Deterministic interleaving: a journal trigger fires when the restore of the SECOND
    // workspace starts (its workspace_restore journal row) and attempts the concurrent
    // writer's lease on that workspace at that moment. INSERT OR IGNORE records the attempt
    // without aborting the journal insert when the lease slot is already taken.
    const marker = processStartMarker(process.pid);
    const db = new DatabaseSync(h.registry.dbPath);
    try {
      db.exec(
        `CREATE TABLE concurrent_attempts (workspace_id TEXT NOT NULL); ` +
          `CREATE TRIGGER concurrent_writer_during_second_restore AFTER INSERT ON journal ` +
          `WHEN NEW.operation = 'workspace_restore' AND NEW.scope = 'workspace:${second.id}' BEGIN ` +
          `INSERT INTO concurrent_attempts VALUES ('${second.id}'); ` +
          `INSERT OR IGNORE INTO leases (workspace_id, owner_session_id, owner_pid, owner_start_marker, generation, acquired_at, heartbeat_at) ` +
          `VALUES ('${second.id}', 'concurrent-writer', ${process.pid}, '${marker}', 1, 0, 0); ` +
          `END`,
      );
    } finally {
      db.close();
    }

    const result = await routeOddWrite({
      state,
      toolName: "bash",
      toolInput: { command },
      toolCallId: "call-missing-bash-two-missing-race",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    // The concurrent attempt really happened during the second restore...
    const attempts = new DatabaseSync(h.registry.dbPath, { readOnly: true });
    try {
      const rows = attempts.prepare("SELECT workspace_id FROM concurrent_attempts").all() as Array<{
        workspace_id: string;
      }>;
      expect(rows.map((row) => row.workspace_id)).toEqual([second.id]);
    } finally {
      attempts.close();
    }
    // ...but it could not take the lease: this session's gate lease stayed held throughout.
    expect(getLease(first.id, { dbPath: h.registry.dbPath })?.ownerSessionId).toBe("session-1");
    expect(getLease(second.id, { dbPath: h.registry.dbPath })?.ownerSessionId).toBe("session-1");
    expect(() =>
      acquireLease(
        second.id,
        { sessionId: "concurrent-writer", pid: process.pid, startMarker: marker },
        { dbPath: h.registry.dbPath },
      ),
    ).toThrow();
    // Both workspaces restored successfully; no refusal-with-persistent-restore state.
    expect(existsSync(first.path)).toBe(true);
    expect(existsSync(second.path)).toBe(true);
    expect(h.registry.workspaces.get(first.id)?.lifecycle).toBe("active");
    expect(h.registry.workspaces.get(second.id)?.lifecycle).toBe("active");
    expect(state.binding.kind).toBe("managed");
    expect(state.binding.kind === "managed" ? state.binding.workspace.id : undefined).toBe(
      first.id,
    );
    expect(state.leases.has(first.id)).toBe(true);
    expect(state.leases.has(second.id)).toBe(true);
  });

  it("missing binding + bash write spanning two missing workspaces releases the attempt leases and stays missing when the second restore genuinely fails", async () => {
    const first = await createRootWorkspace(h.context({ name: "first-missing" }));
    const second = await createRootWorkspace(h.context({ name: "second-missing-workspace" }));
    await rm(first.path, { recursive: true, force: true });
    await rm(second.path, { recursive: true, force: true });
    h.registry.workspaces.setRecoveryRevision(second.id, "0".repeat(40));
    const state = await missingState(first);
    const command = `touch "${join(first.path, "a.txt")}" && touch "${join(second.path, "b.txt")}"`;
    const route = (toolCallId: string) =>
      routeOddWrite({
        state,
        toolName: "bash",
        toolInput: { command },
        toolCallId,
        cwd: h.repo,
        host: host(),
      });

    const refusal = await route("first");
    expect(refusal).toMatchObject({ handled: true, block: true });
    for (const attempt of [refusal, await route("retry")]) {
      expect(attempt).toMatchObject({ handled: true, block: true });
      expect(state.binding.kind).toBe("missing");
      expect(state.leases.has(first.id)).toBe(false);
      expect(state.leases.has(second.id)).toBe(false);
      expect(getLease(first.id, { dbPath: h.registry.dbPath })).toBeNull();
      expect(getLease(second.id, { dbPath: h.registry.dbPath })).toBeNull();
    }
  });

  it("missing binding + owned ODD of a missing-lifecycle workspace restores the owner and redirects", async () => {
    const gone = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/gone-odd.md" }));
    await rm(gone.workspace.path, { recursive: true, force: true });
    h.registry.workspaces.setLifecycle(gone.workspace.id, "missing");
    const state = await missingState(
      h.registry.workspaces.get(gone.workspace.id) ?? gone.workspace,
    );
    const input: Record<string, unknown> = { path: "odd/tasks/gone-odd.md", content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-missing-owner",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "block" in result ? result.block : undefined).not.toBe(true);
    expect(input.path).toBe(join(gone.workspace.path, "odd/tasks/gone-odd.md"));
    expect(h.registry.workspaces.get(gone.workspace.id)?.lifecycle).toBe("active");
    expect(existsSync(gone.workspace.path)).toBe(true);
  });
});

describe("routeOddWrite not handled (rule 8)", () => {
  it("returns undefined for other tools, non-string paths, non-ODD primary paths and ODD paths outside the repo", async () => {
    const state = await primaryState();
    const cases: Array<{ toolName: string; toolInput: unknown; cwd: string }> = [
      { toolName: "read", toolInput: { path: "odd/tasks/x.md" }, cwd: h.repo },
      { toolName: "write", toolInput: { path: 42 }, cwd: h.repo },
      { toolName: "write", toolInput: { path: "src/x.ts" }, cwd: h.repo },
      {
        toolName: "write",
        toolInput: { path: join(h.root, "elsewhere", "odd", "tasks", "x.md") },
        cwd: h.repo,
      },
      { toolName: "bash", toolInput: { path: "odd/tasks/x.md" }, cwd: h.repo },
    ];
    for (const [index, item] of cases.entries()) {
      const result = await routeOddWrite({
        state,
        toolName: item.toolName,
        toolInput: item.toolInput,
        toolCallId: `call-8-${index}`,
        cwd: item.cwd,
        host: host(),
      });
      expect(result).toBeUndefined();
    }
    expect(state.pendingMove).toBeNull();
    expect(h.registry.workspaces.list()).toHaveLength(0);
  });

  it("returns undefined when disabled or when there is no registry/repository", async () => {
    const disabled = await primaryState({ config: { ...h.config, enabled: false } });
    expect(
      await routeOddWrite({
        state: disabled,
        toolName: "write",
        toolInput: { path: "odd/tasks/x.md" },
        toolCallId: "call-disabled",
        cwd: h.repo,
        host: host(),
      }),
    ).toBeUndefined();

    const noRegistry = runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "primary", primaryPath: h.repo },
      registry: null,
      repository: await repository(),
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
    });
    expect(
      await routeOddWrite({
        state: noRegistry,
        toolName: "write",
        toolInput: { path: "odd/tasks/x.md" },
        toolCallId: "call-noreg",
        cwd: h.repo,
        host: host(),
      }),
    ).toBeUndefined();

    const noRepository = await primaryState();
    (noRepository as { repository: unknown }).repository = null;
    expect(
      await routeOddWrite({
        state: noRepository,
        toolName: "write",
        toolInput: { path: "odd/tasks/x.md" },
        toolCallId: "call-norepo",
        cwd: h.repo,
        host: host(),
      }),
    ).toBeUndefined();
    expect(existsSync(join(h.repo, "odd/tasks/x.md"))).toBe(false);
    expect(h.registry.workspaces.list()).toHaveLength(0);
  });

  it("preserves the existing guard behaviour for a plain primary write the route does not handle", async () => {
    const { evaluateWriteGuard, primaryCheckoutReason } = await import("../../lib/guard.ts");
    const state = await primaryState();
    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: { path: "src/x.ts" },
      toolCallId: "call-preserve",
      cwd: h.repo,
      host: host(),
    });
    expect(result).toBeUndefined();
    expect(
      evaluateWriteGuard({
        enabled: true,
        toolName: "write",
        binding: state.binding,
        hasLease: false,
        primaryBranch: "main",
        principalBranch: "main",
      }),
    ).toEqual({ block: true, reason: primaryCheckoutReason("main") });
    await commitAll(h.repo, "keep main");
  });
});

describe("routeOddWrite session-ODD association and workspace ODD metadata", () => {
  async function managedState(homeId: string): Promise<RuntimeState> {
    const home = h.registry.workspaces.get(homeId);
    if (home === null) throw new Error("home workspace missing");
    return runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "managed", workspace: home },
      registry: h.registry,
      repository: await repository(),
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
      leases: new Map([[homeId, 1]]),
    });
  }

  it("created: records session-ODD for the new worktree and keeps its primary/active ODD", async () => {
    const state = await primaryState();
    const input: Record<string, unknown> = {
      path: "odd/tasks/created-odd.md",
      content: "# Created\n",
    };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-session-odd-created",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled && !result.block ? result.kind : undefined).toBe("created");
    const workspace = h.registry.workspaces.list()[0];
    if (workspace === undefined) throw new Error("workspace was not created");
    expect(workspace.primaryOdd).toEqual({ path: "odd/tasks/created-odd.md", aliases: [] });
    expect(workspace.activeOdd).toBe("odd/tasks/created-odd.md");
    expect(workspace.associatedOdds).toEqual([]);
    const touches = h.registry.sessionOdds.listForSession("session-1");
    expect(touches.map((touch) => [touch.workspaceId, touch.oddPath])).toEqual([
      [workspace.id, "odd/tasks/created-odd.md"],
    ]);
    expect(h.registry.sessionOdds.listForWorkspace(workspace.id)).toHaveLength(1);
  });

  it("enter: a second ODD written into an existing worktree unions associatedOdds, moves activeOdd, keeps primary and does not duplicate on repeat", async () => {
    const workspace = await createRootWorkspace({ ...h.context(), name: "multi-odd-work" });
    h.registry.workspaces.setOdd(workspace.id, {
      primaryOdd: { path: "odd/tasks/first-odd.md", aliases: [] },
      activeOdd: "odd/tasks/first-odd.md",
    });
    const state = await primaryState();
    const target = join(workspace.path, "odd/tasks/second-odd.md");

    for (const call of ["call-enter-1", "call-enter-2"]) {
      const input: Record<string, unknown> = { path: target, content: "x\n" };
      const result = await routeOddWrite({
        state,
        toolName: "write",
        toolInput: input,
        toolCallId: call,
        cwd: h.repo,
        host: host(),
      });
      expect(result?.handled && !result.block ? result.kind : undefined).toBe("enter");
      expect(input.path).toBe(target);
    }

    const updated = h.registry.workspaces.get(workspace.id);
    expect(updated?.primaryOdd).toEqual({ path: "odd/tasks/first-odd.md", aliases: [] });
    expect(updated?.associatedOdds).toEqual([{ path: "odd/tasks/second-odd.md", aliases: [] }]);
    expect(updated?.activeOdd).toBe("odd/tasks/second-odd.md");
    expect(
      h.registry.sessionOdds.listForWorkspace(workspace.id).map((touch) => touch.oddPath),
    ).toEqual(["odd/tasks/second-odd.md"]);
  });

  it("resume: redirecting an owned ODD edit records session-ODD for the owner", async () => {
    const created = await createOrReuseOddWorkspace(
      h.context({ oddPath: "odd/tasks/owned-odd.md" }),
    );
    const state = await primaryState();
    const input: Record<string, unknown> = {
      path: "odd/tasks/owned-odd.md",
      edits: [{ oldText: "a", newText: "b" }],
    };

    const result = await routeOddWrite({
      state,
      toolName: "edit",
      toolInput: input,
      toolCallId: "call-session-odd-resume",
      cwd: h.repo,
      host: host(),
    });

    expect(result?.handled && !result.block ? result.kind : undefined).toBe("resume");
    expect(
      h.registry.sessionOdds.listForWorkspace(created.workspace.id).map((t) => t.oddPath),
    ).toEqual(["odd/tasks/owned-odd.md"]);
    expect(h.registry.workspaces.get(created.workspace.id)?.activeOdd).toBe(
      "odd/tasks/owned-odd.md",
    );
  });

  it("associate: writing another worktree's ODD from home records session-workspace and session-ODD without moving", async () => {
    const home = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/home-odd.md" }));
    const other = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/other-odd.md" }));
    const state = await managedState(home.workspace.id);
    const target = join(other.workspace.path, "odd/tasks/other-odd.md");
    const input: Record<string, unknown> = { path: target, content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-session-odd-associate",
      cwd: home.workspace.path,
      host: host(),
    });

    expect(result?.handled && !result.block ? result.kind : undefined).toBe("associate");
    expect(h.registry.associations.currentWorkspaceForSession("session-1")).toBe(
      other.workspace.id,
    );
    expect(
      h.registry.sessionOdds.listForSession("session-1").map((t) => [t.workspaceId, t.oddPath]),
    ).toEqual([[other.workspace.id, "odd/tasks/other-odd.md"]]);
  });

  it("home-owned: a write to an ODD the home workspace owns records session-ODD and moves activeOdd, still returning undefined", async () => {
    const home = await createOrReuseOddWorkspace(h.context({ oddPath: "odd/tasks/home-odd.md" }));
    h.registry.workspaces.setOdd(home.workspace.id, {
      associatedOdds: [{ path: "odd/tasks/home-second.md", aliases: [] }],
    });
    const state = await managedState(home.workspace.id);
    const input: Record<string, unknown> = { path: "odd/tasks/home-second.md", content: "x\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "call-session-odd-home",
      cwd: home.workspace.path,
      host: host(),
    });

    expect(result).toBeUndefined();
    expect(input.path).toBe("odd/tasks/home-second.md");
    const updated = h.registry.workspaces.get(home.workspace.id);
    expect(updated?.primaryOdd).toEqual({ path: "odd/tasks/home-odd.md", aliases: [] });
    expect(updated?.associatedOdds).toEqual([{ path: "odd/tasks/home-second.md", aliases: [] }]);
    expect(updated?.activeOdd).toBe("odd/tasks/home-second.md");
    expect(
      h.registry.sessionOdds.listForSession("session-1").map((t) => [t.workspaceId, t.oddPath]),
    ).toEqual([[home.workspace.id, "odd/tasks/home-second.md"]]);
  });
});
