import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorkspaceManager, MANAGER_FALLBACK_REASON } from "../../../lib/manager.ts";
import { openRegistry, type Registry } from "../../../lib/registry/index.ts";
import {
  createManagerActions,
  type ManagerComponent,
  type ManagerComponentFactory,
  type ManagerKeybindings,
  type ManagerTui,
} from "../../../lib/tui/index.ts";
import { createFakeContext, createStubAdapter, runtimeState } from "../fake.ts";
import { plainTheme } from "./helpers.ts";

let stateDir: string;
let registry: Registry;
let repositoryId: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pi-ws-manager-"));
  registry = openRegistry(join(stateDir, "registry.db"));
  repositoryId = registry.repositories.upsert({
    commonDir: join(stateDir, "repo/.git"),
    primaryPath: join(stateDir, "repo"),
  }).id;
});

afterEach(async () => {
  registry.close();
  await rm(stateDir, { recursive: true, force: true });
});

function runtime(
  binding: ReturnType<typeof runtimeState>["binding"] = {
    kind: "primary",
    primaryPath: join(stateDir, "repo"),
  },
) {
  return runtimeState({
    adapter: createStubAdapter(),
    binding,
    registry,
    repository: {
      id: repositoryId,
      commonDir: join(stateDir, "repo/.git"),
      topLevel: join(stateDir, "repo"),
      primaryPath: join(stateDir, "repo"),
    },
  });
}

const fakeTui: ManagerTui = {
  requestRender: () => {},
  terminal: { rows: 24, columns: 100 },
};
const fakeKeys: ManagerKeybindings = { matches: () => false };

describe("/workspace manager wiring", () => {
  it("falls back to the registry list when the host has no custom TUI surface", async () => {
    const outcome = await createWorkspaceManager({
      state: runtime(),
      ctx: createFakeContext(),
    }).open();

    expect(outcome.kind).toBe("unavailable");
    if (outcome.kind === "unavailable") {
      expect(outcome.reason).toBe(MANAGER_FALLBACK_REASON);
    }
  });

  it("opens the two-pane TUI through ctx.ui.custom and reports a closed outcome", async () => {
    const workspacePath = join(stateDir, "worktrees/feature-work");
    await mkdir(workspacePath, { recursive: true });
    const created = registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId,
        kind: "root",
        provenance: "manual",
        displayName: "feature-work",
        path: workspacePath,
      }).id,
      { lifecycle: "active" },
    );
    associateSessionTo(created.id);

    const ctx = createFakeContext();
    let rendered: string[] = [];
    let called = false;
    const custom = async (factory: ManagerComponentFactory): Promise<unknown> => {
      called = true;
      const component = factory(fakeTui, plainTheme(), fakeKeys, () => {});
      const built = (await component) as ManagerComponent;
      rendered = built.render(100);
      return undefined;
    };
    (ctx.ui as unknown as Record<string, unknown>).custom = custom;

    const outcome = await createWorkspaceManager({ state: runtime(), ctx }).open();

    expect(called).toBe(true);
    expect(outcome.kind).toBe("closed");
    expect(rendered.join("\n")).toContain("feature-work");
    expect(rendered.join("\n")).toContain("Sessions");
  });

  it("closes on Escape even though the host keybindings only resolve namespaced ids", async () => {
    const ctx = createFakeContext();
    let closed = false;
    (ctx.ui as unknown as Record<string, unknown>).custom = async (
      factory: ManagerComponentFactory,
    ): Promise<unknown> => {
      const built = (await factory(fakeTui, plainTheme(), fakeKeys, () => {
        closed = true;
      })) as ManagerComponent;
      built.handleInput("\x1b");
      return undefined;
    };

    await createWorkspaceManager({ state: runtime(), ctx }).open();

    expect(closed).toBe(true);
  });

  it("lists an automatic workspace on first open", async () => {
    const workspacePath = join(stateDir, "worktrees/prov");
    await mkdir(workspacePath, { recursive: true });
    const created = registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId,
        kind: "root",
        provenance: "automatic",
        displayName: "provisional-1",
        path: workspacePath,
      }).id,
      { lifecycle: "active" },
    );
    associateSessionTo(created.id);
    const ctx = createFakeContext();
    let rendered: string[] = [];
    (ctx.ui as unknown as Record<string, unknown>).custom = async (
      factory: ManagerComponentFactory,
    ): Promise<unknown> => {
      const built = (await factory(fakeTui, plainTheme(), fakeKeys, () => {})) as ManagerComponent;
      rendered = built.render(100);
      return undefined;
    };

    await createWorkspaceManager({ state: runtime(), ctx }).open();

    expect(rendered.join("\n")).toContain("provisional-1");
  });

  it("draws a bordered box whose every line fills the width it was given", async () => {
    const ctx = createFakeContext();
    let rendered: string[] = [];
    (ctx.ui as unknown as Record<string, unknown>).custom = async (
      factory: ManagerComponentFactory,
    ): Promise<unknown> => {
      const built = (await factory(fakeTui, plainTheme(), fakeKeys, () => {})) as ManagerComponent;
      rendered = built.render(90);
      return undefined;
    };

    await createWorkspaceManager({ state: runtime(), ctx }).open();

    expect(rendered.length).toBeGreaterThan(4);
    for (const line of rendered) expect(visibleWidth(line)).toBe(90);
    expect(rendered[0]?.startsWith("╭")).toBe(true);
    expect(rendered.at(-1)?.startsWith("╰")).toBe(true);
    expect(rendered.join("\n")).toContain("esc");
    expect(rendered.join("\n")).not.toContain("esc close");
  });

  it("o on a workspace row closes the panel and reports the ODD path to open", async () => {
    const workspacePath = join(stateDir, "worktrees/odd-work");
    await mkdir(join(workspacePath, "odd/tasks"), { recursive: true });
    await writeFile(
      join(workspacePath, "odd/tasks/odd-work.md"),
      "# Odd work\n\n## Tasks\n- T1 [ ] S1 — pending work\n",
      "utf8",
    );
    const created = registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId,
        kind: "root",
        provenance: "manual",
        displayName: "odd-work",
        path: workspacePath,
      }).id,
      { lifecycle: "active" },
    );
    registry.workspaces.setOdd(created.id, {
      primaryOdd: { path: "odd/tasks/odd-work.md", aliases: [] },
      activeOdd: "odd/tasks/odd-work.md",
    });
    associateSessionTo(created.id);

    const ctx = createFakeContext();
    let outcome = await createWorkspaceManager({ state: runtime(), ctx }).open();
    expect(outcome.kind).toBe("unavailable");

    (ctx.ui as unknown as Record<string, unknown>).custom = async (
      factory: ManagerComponentFactory,
    ): Promise<unknown> => {
      const built = (await factory(fakeTui, plainTheme(), fakeKeys, () => {})) as ManagerComponent;
      built.handleInput("\u001b[B");
      built.handleInput("o");
      await built.settled();
      return undefined;
    };

    outcome = await createWorkspaceManager({ state: runtime(), ctx }).open();
    expect(outcome).toEqual({
      kind: "odd",
      oddPath: join(workspacePath, "odd/tasks/odd-work.md"),
    });
  });

  async function seedManagedWorktree(displayName: string) {
    const workspacePath = join(stateDir, "worktrees", displayName);
    await mkdir(workspacePath, { recursive: true });
    return registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId,
        kind: "root",
        provenance: "automatic",
        displayName,
        path: workspacePath,
      }).id,
      { lifecycle: "active" },
    );
  }

  function associateSessionTo(worktreeId: string) {
    registry.sessions.upsert({ id: "session-1", repositoryId, name: "session one" });
    registry.associations.append({
      sessionId: "session-1",
      workspaceId: worktreeId,
      cwd: join(stateDir, "worktrees", "irrelevant"),
    });
  }

  it("marks a mid-session-created worktree current at panel open from the session association, not the primary binding", async () => {
    const managed = await seedManagedWorktree("current-work");
    associateSessionTo(managed.id);

    const actions = createManagerActions(runtime());
    const data = await actions.reload();
    expect(data.unavailable).toBeNull();
    expect(data.currentWorkspaceId).toBe(managed.id);
    const managedRow = data.workspaces.find((row) => row.id === managed.id);
    const primaryRow = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(managedRow?.isCurrent).toBe(true);
    expect(primaryRow?.isCurrent).not.toBe(true);

    const ctx = createFakeContext();
    let rendered: string[] = [];
    (ctx.ui as unknown as Record<string, unknown>).custom = async (
      factory: ManagerComponentFactory,
    ): Promise<unknown> => {
      const built = (await factory(fakeTui, plainTheme(), fakeKeys, () => {})) as ManagerComponent;
      rendered = built.render(100);
      return undefined;
    };
    await createWorkspaceManager({ state: runtime(), ctx }).open();
    const lines = rendered.join("\n").split("\n");
    expect(lines.some((line) => line.includes("current-work") && line.includes("current"))).toBe(
      true,
    );
    expect(
      lines.some((line) => line.includes("primary checkout") && line.includes("· current")),
    ).toBe(false);
  });

  it("falls back to the managed binding when the session has no registry association", async () => {
    const managed = await seedManagedWorktree("bound-work");
    registry.sessions.upsert({ id: "session-1", repositoryId, name: "bound session" });
    const state = runtime({ kind: "managed", workspace: managed });

    const data = await createManagerActions(state).reload();
    expect(data.currentWorkspaceId).toBe(managed.id);
    expect(data.workspaces.find((row) => row.id === managed.id)?.isCurrent).toBe(true);
    expect(data.workspaces.find((row) => row.isPrimaryCheckout === true)?.isCurrent).not.toBe(true);
  });

  it("prefers the latest session association over a stale managed binding", async () => {
    const bound = await seedManagedWorktree("bound-stale");
    const associated = await seedManagedWorktree("associated-now");
    associateSessionTo(associated.id);
    const state = runtime({ kind: "managed", workspace: bound });

    const data = await createManagerActions(state).reload();
    expect(data.currentWorkspaceId).toBe(associated.id);
    expect(data.workspaces.find((row) => row.id === associated.id)?.isCurrent).toBe(true);
    expect(data.workspaces.find((row) => row.id === bound.id)?.isCurrent).not.toBe(true);
  });

  it("degrades to a readable message when the custom surface throws", async () => {
    const ctx = createFakeContext();
    (ctx.ui as unknown as Record<string, unknown>).custom = async () => {
      throw new Error("terminal is not interactive");
    };

    const outcome = await createWorkspaceManager({ state: runtime(), ctx }).open();

    expect(outcome.kind).toBe("unavailable");
    if (outcome.kind === "unavailable") {
      expect(outcome.reason).toContain("terminal is not interactive");
    }
  });
});
