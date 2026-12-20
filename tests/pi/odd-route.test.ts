import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { bashWriteTargets } from "../../lib/bash-writes.ts";
import { resolveRepository } from "../../lib/git/index.ts";
import { createOrReuseOddWorkspace, createRootWorkspace } from "../../lib/lifecycle/index.ts";
import { routeOddWrite } from "../../lib/odd-route.ts";
import type { RuntimeState } from "../../lib/runtime.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { commitAll, git, writeFileAt } from "../core/git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../core/lifecycle/helpers.ts";
import {
  createFakeContext,
  createFakePi,
  createStubAdapter,
  type FakePi,
  runtimeState,
} from "./fake.ts";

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

describe("extension ODD write interception (I3)", () => {
  it("rule 7: rewrites before the guard, registers, and appends the note to the tool result; primary stays clean", async () => {
    const pi: FakePi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo, host: pi });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const state = installed.state();
    if (state === null) throw new Error("extension did not bootstrap");
    expect(state.binding.kind).toBe("primary");

    const input: Record<string, unknown> = {
      path: "odd/tasks/ext-odd.md",
      content: "# Ext odd\n",
    };
    const callResult = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "ext-call-1", input },
      ctx,
    );
    // Handled by the route, so the primary guard (which would block a primary write) never ran.
    expect(callResult).toBeUndefined();
    const workspace = fixture.registry.workspaces.list()[0];
    if (!workspace) throw new Error("workspace was not created");
    expect(input.path).toBe(join(workspace.path, "odd/tasks/ext-odd.md"));
    // The session is not moved: the worktree joins its workspaces instead.
    expect(state.pendingMove).toBeNull();
    expect(fixture.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      workspace.id,
    );
    expect(pi.entries).toHaveLength(1);
    expect(pi.entries[0]?.data).toMatchObject({ root: workspace.path, evidence: "pi-workspaces" });
    // Creation is announced as its own transcript block, not as a note inside the tool output.
    expect(state.toolNotes.get("ext-call-1")).toBeUndefined();
    const announcement = pi.sentMessages.find(
      (message) => message.customType === "pi-workspaces.odd-worktree",
    );
    expect(announcement?.display).toBe(true);
    expect(announcement?.content).toContain("ODD worktree created and registered");
    expect(announcement?.content).toContain("odd/tasks/ext-odd.md");
    expect(announcement?.content).toContain(workspace.path);
    expect(announcement?.content).toContain(workspace.branch ?? "");
    expect(announcement?.content).toContain("Work on the ODD there.");
    expect(announcement?.options).toEqual({ deliverAs: "steer", triggerTurn: true });

    // Subsequent real write of the fake pipeline at the rewritten path.
    await mkdir(dirname(input.path as string), { recursive: true });
    await writeFile(input.path as string, input.content as string);
    expect(existsSync(join(workspace.path, "odd/tasks/ext-odd.md"))).toBe(true);
    expect(await readFile(join(workspace.path, "odd/tasks/ext-odd.md"), "utf8")).toBe(
      "# Ext odd\n",
    );
    expect(await git(fixture.repo, ["status", "--porcelain"])).toBe("");

    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "write",
        toolCallId: "ext-call-1",
        input,
        content: [{ type: "text", text: `Successfully wrote ${input.path}` }],
        isError: false,
      },
      ctx,
    );
    // Creation is announced as its own transcript block; the tool result is left untouched.
    expect(result).toBeUndefined();
  });

  it("rule 3: a write inside an existing managed workspace gets no note and takes a lease", async () => {
    const pi: FakePi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo, host: pi });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const state = installed.state();
    if (state === null) throw new Error("extension did not bootstrap");
    const workspace = await createRootWorkspace({ ...fixture.context(), name: "existing" });
    const target = join(workspace.path, "src", "file.ts");
    const input: Record<string, unknown> = { path: target, content: "x\n" };
    const callResult = await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "existing-call", input },
      ctx,
    );
    expect(callResult).toBeUndefined();
    expect(input.path).toBe(target);
    expect(state.toolNotes.size).toBe(0);
    expect(state.leases.has(workspace.id)).toBe(true);
    const result = await pi.fire(
      "tool_result",
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "existing-call",
        input,
        content: [{ type: "text", text: "Successfully edited" }],
        isError: false,
      },
      ctx,
    );
    expect(result).toBeUndefined();
  });

  it("rule 8 via the extension: a plain primary write still gets the guard block", async () => {
    const pi: FakePi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo, host: pi });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const result = (await pi.fire(
      "tool_call",
      {
        type: "tool_call",
        toolName: "write",
        toolCallId: "ext-call-plain",
        input: { path: "src/plain.ts", content: "x\n" },
      },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("primary checkout");
    expect(fixture.registry.workspaces.list()).toHaveLength(0);
  });

  it("rule 8 via the extension: a primary write stays blocked when the primary checkout is recorded as a delegation parent workspace (S1)", async () => {
    const repo = await routeRepository();
    const primaryId = `primary:${repo.id}`;
    fixture.registry.workspaces.createIntent({
      id: primaryId,
      repositoryId: repo.id,
      kind: "root",
      provenance: "external",
      displayName: "primary checkout",
      namingSource: "manual",
      path: fixture.repo,
      branch: "main",
      baseRevision: null,
      lifecycle: "provisional",
    });
    fixture.registry.workspaces.markCreated(primaryId, {
      gitAdminDir: null,
      branch: "main",
      baseRevision: null,
      lifecycle: "provisional",
    });
    const pi: FakePi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo, host: pi });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const input = { path: "src/plain.ts", content: "x\n" };
    const result = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "write", toolCallId: "ext-call-primary-record", input },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("primary checkout");
    // The call is refused untouched: the primary record is never adopted as a managed target.
    expect(input.path).toBe("src/plain.ts");
    expect(fixture.registry.workspaces.list().map((workspace) => workspace.id)).toEqual([
      primaryId,
    ]);
  });

  it("rule 8 via the extension: an ODD edit is never routed to a primary delegation parent with historical ODD ownership (S1)", async () => {
    const repo = await routeRepository();
    const id = `primary:${repo.id}`;
    const path = "odd/tasks/existing.md";
    await writeFileAt(fixture.repo, path, "# Existing\n");
    await commitAll(fixture.repo, "track existing ODD");
    fixture.registry.workspaces.createIntent({
      id,
      repositoryId: repo.id,
      kind: "root",
      provenance: "external",
      displayName: "primary checkout",
      namingSource: "manual",
      path: fixture.repo,
      branch: "main",
      baseRevision: null,
      lifecycle: "provisional",
    });
    fixture.registry.workspaces.markCreated(id, {
      gitAdminDir: null,
      branch: "main",
      baseRevision: null,
      lifecycle: "provisional",
    });
    fixture.registry.workspaces.setOdd(id, {
      primaryOdd: { path, aliases: [] },
      activeOdd: path,
    });

    const pi = createFakePi({ settings: {} });
    installed = install(pi, { stateDir: fixture.stateDir, mergeCycle: async () => null });
    const ctx = createFakeContext({ cwd: fixture.repo, recordedCwd: fixture.repo, host: pi });
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);

    const input = { path, oldText: "Existing", newText: "Changed" };
    const result = (await pi.fire(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "historical-parent", input },
      ctx,
    )) as { block?: boolean } | undefined;
    // Either the route leaves the edit alone (then the primary guard refuses it) or the
    // edit never lands in the primary checkout at all; the primary record is never leased.
    if (result?.block !== true) {
      expect(input.path).not.toBe(path);
      expect(input.path).not.toBe(join(fixture.repo, path));
    }
    expect(installed.state()?.leases.has(id)).toBe(false);
  });
});

async function routeRepository() {
  const info = await resolveRepository(fixture.repo);
  const record = fixture.registry.repositories.upsert({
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

async function sharedRouteFixture() {
  await writeFileAt(fixture.repo, ".gitignore", "odd/\n");
  await writeFileAt(fixture.repo, "README.md", "hi\n");
  await commitAll(fixture.repo, "ignore odd");
  await writeFileAt(fixture.repo, "odd/tasks/shared.md", "# Shared\n");
  const owner = await createOrReuseOddWorkspace(
    fixture.context({ oddPath: "odd/tasks/shared.md" }),
  );
  const second = await createRootWorkspace(fixture.context({ name: "Second Work" }));
  return { owner: owner.workspace, second };
}

async function primaryRouteState(): Promise<RuntimeState> {
  return runtimeState({
    adapter: createStubAdapter(),
    binding: { kind: "primary", primaryPath: fixture.repo },
    registry: fixture.registry,
    repository: await routeRepository(),
    config: fixture.config,
    stateDir: fixture.stateDir,
    sessionId: "session-1",
  });
}

async function managedRouteState(workspace: WorkspaceRecord): Promise<RuntimeState> {
  return runtimeState({
    adapter: createStubAdapter(),
    binding: {
      kind: "managed",
      workspace: fixture.registry.workspaces.get(workspace.id) ?? workspace,
    },
    registry: fixture.registry,
    repository: await routeRepository(),
    config: fixture.config,
    stateDir: fixture.stateDir,
    sessionId: "session-1",
    leases: new Map([[workspace.id, 1]]),
  });
}

describe("shared odd (T2): routing through the odd/tasks symlink", () => {
  it("from primary, a new ODD addressed through a second worktree symlink enters that worktree instead of creating one", async () => {
    const { second } = await sharedRouteFixture();
    const state = await primaryRouteState();
    const target = join(second.path, "odd/tasks/brand-new.md");
    const input: Record<string, unknown> = { path: target, content: "# New\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "shared-new",
      cwd: fixture.repo,
      host: createFakePi(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "kind" in result ? result.kind : undefined).toBe("enter");
    expect(result && "workspaceId" in result ? result.workspaceId : undefined).toBe(second.id);
    expect(input.path).toBe(target);
    expect(fixture.registry.workspaces.list()).toHaveLength(2);
    expect(fixture.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      second.id,
    );
    await writeFile(target, "# New\n");
    expect(await readFile(join(fixture.repo, "odd/tasks/brand-new.md"), "utf8")).toBe("# New\n");
  });

  it("from primary, an owned ODD addressed through a second worktree symlink is not rewritten to the owner", async () => {
    const { second } = await sharedRouteFixture();
    const state = await primaryRouteState();
    const target = join(second.path, "odd/tasks/shared.md");
    const input: Record<string, unknown> = { path: target, content: "# Edited\n" };

    const result = await routeOddWrite({
      state,
      toolName: "edit",
      toolInput: input,
      toolCallId: "shared-owned",
      cwd: fixture.repo,
      host: createFakePi(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "kind" in result ? result.kind : undefined).toBe("enter");
    expect(result && "workspaceId" in result ? result.workspaceId : undefined).toBe(second.id);
    expect(input.path).toBe(target);
    expect(fixture.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      second.id,
    );
  });

  it("from a second worktree session, a write through the owner's symlink path associates with the owner", async () => {
    const { owner, second } = await sharedRouteFixture();
    const state = await managedRouteState(second);
    const target = join(owner.path, "odd/tasks/shared.md");
    const input: Record<string, unknown> = { path: target, content: "# Edited\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "shared-associate",
      cwd: second.path,
      host: createFakePi(),
    });

    expect(result?.handled).toBe(true);
    expect(result && "kind" in result ? result.kind : undefined).toBe("associate");
    expect(result && "workspaceId" in result ? result.workspaceId : undefined).toBe(owner.id);
    expect(input.path).toBe(target);
    expect(fixture.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      owner.id,
    );
  });

  it("from the owning worktree, a relative shared ODD write stays untouched and is recorded there", async () => {
    const { owner } = await sharedRouteFixture();
    const state = await managedRouteState(owner);
    const input: Record<string, unknown> = { path: "odd/tasks/shared.md", content: "# Edited\n" };

    const result = await routeOddWrite({
      state,
      toolName: "write",
      toolInput: input,
      toolCallId: "shared-home",
      cwd: owner.path,
      host: createFakePi(),
    });

    expect(result).toBeUndefined();
    expect(input.path).toBe("odd/tasks/shared.md");
    expect(fixture.registry.associations.currentWorkspaceForSession(state.sessionId)).toBe(
      owner.id,
    );
    expect(fixture.registry.workspaces.list()).toHaveLength(2);
  });

  it("bash write targets through a shared symlink stay logically inside that worktree", async () => {
    const { second } = await sharedRouteFixture();
    const root = await realpath(second.path);
    expect(bashWriteTargets("echo x > odd/tasks/bash-new.md", second.path)).toEqual([
      join(root, "odd/tasks/bash-new.md"),
    ]);
    expect(
      bashWriteTargets(`printf x > ${join(second.path, "odd/tasks/abs-new.md")}`, fixture.repo),
    ).toEqual([join(root, "odd/tasks/abs-new.md")]);
  });
});
