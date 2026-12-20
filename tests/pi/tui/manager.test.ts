import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkspaceManager, MANAGER_FALLBACK_REASON } from "../../../lib/manager.ts";
import { openRegistry, type Registry } from "../../../lib/registry/index.ts";
import {
  createManagerActions,
  createManagerComponent,
  type ManagerActions,
  type ManagerComponent,
  type ManagerComponentFactory,
  type ManagerData,
  type ManagerKeybindings,
  type ManagerTui,
} from "../../../lib/tui/index.ts";
import { createFakeContext, createStubAdapter, runtimeState } from "../fake.ts";
import {
  fakeActions,
  managerData,
  plainTheme,
  realKeys,
  sessionRow,
  workspaceRow,
} from "./helpers.ts";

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

describe("/workspace manager live refresh", () => {
  function flushMicrotasks(): Promise<void> {
    let chain: Promise<void> = Promise.resolve();
    for (let index = 0; index < 20; index += 1) chain = chain.then(() => undefined);
    return chain;
  }

  function refreshHarness(options: {
    data: ManagerData;
    reloadImpl: (call: number) => Promise<ManagerData>;
    previewWorktreeRemoval?: ManagerActions["previewWorktreeRemoval"];
    initial?: Parameters<typeof createManagerComponent>[0]["initial"];
  }) {
    const reloadCalls: Array<boolean | undefined> = [];
    const base = fakeActions({ reloadData: options.data });
    const actions: ManagerActions = {
      ...base,
      ...(options.previewWorktreeRemoval === undefined
        ? {}
        : { previewWorktreeRemoval: options.previewWorktreeRemoval }),
      async reload(allProjects?: boolean) {
        reloadCalls.push(allProjects);
        return options.reloadImpl(reloadCalls.length);
      },
    };
    let closed = false;
    const component = createManagerComponent({
      data: options.data,
      actions,
      theme: plainTheme(),
      match: realKeys.matches,
      now: () => 0,
      viewport: 6,
      refreshIntervalMs: 1000,
      ...(options.initial === undefined ? {} : { initial: options.initial }),
      requestRender: () => {},
      done: () => {
        closed = true;
      },
    });
    const dispose = (): void => {
      (component as { dispose?: () => void }).dispose?.();
    };
    return {
      component,
      reloadCalls,
      dispose,
      render: (): string => component.render(200).join("\n"),
      closed: (): boolean => closed,
    };
  }

  it("shows a new workspace row after a refresh tick without reopening", async () => {
    vi.useFakeTimers();
    const first = workspaceRow({ id: "ws-first", displayName: "first-work" });
    const added = workspaceRow({ id: "ws-added", displayName: "added-work" });
    const panel = refreshHarness({
      data: managerData({ workspaces: [first] }),
      reloadImpl: async () => managerData({ workspaces: [first, added] }),
    });
    try {
      expect(panel.render()).not.toContain("added-work");
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(panel.reloadCalls).toEqual([false]);
      expect(panel.render()).toContain("added-work");
    } finally {
      panel.dispose();
      vi.useRealTimers();
    }
  });

  it("updates a session name and the claim owner text once fresh data lands", async () => {
    vi.useFakeTimers();
    const unnamed = workspaceRow({
      id: "primary:repo-1",
      displayName: "primary checkout",
      isPrimaryCheckout: true,
      provenance: "primary",
      primaryClaim: { sessionId: "owner-1", branch: "feat/primary-work" },
      sessions: [sessionRow({ id: "owner-1", name: "(unnamed conversation)" })],
      sessionCount: 1,
    });
    const named = workspaceRow({
      ...unnamed,
      sessions: [sessionRow({ id: "owner-1", name: "derived title now" })],
    });
    const panel = refreshHarness({
      data: managerData({ workspaces: [unnamed] }),
      reloadImpl: async () => managerData({ workspaces: [named] }),
    });
    try {
      expect(panel.render()).toContain("(unnamed conversation)");
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      const rendered = panel.render();
      expect(rendered).not.toContain("(unnamed conversation)");
      const claimLine = rendered.split("\n").find((line) => line.includes("claim")) ?? "";
      expect(claimLine).toContain("derived title now");
    } finally {
      panel.dispose();
      vi.useRealTimers();
    }
  });

  it("preserves selection, pane, tag filter and search across a refresh", async () => {
    vi.useFakeTimers();
    const alpha = workspaceRow({ id: "ws-alpha", displayName: "alpha-work" });
    const beta = workspaceRow({ id: "ws-beta", displayName: "beta-work" });
    const gamma = workspaceRow({ id: "ws-gamma", displayName: "gamma-work" });
    const panel = refreshHarness({
      data: managerData({ workspaces: [alpha, beta] }),
      reloadImpl: async () => managerData({ workspaces: [alpha, beta, gamma] }),
      initial: { tagFilter: "all", search: "work" },
    });
    try {
      panel.component.handleInput("\u001b[B");
      panel.component.handleInput("\t");
      const before = panel.component.state();
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      const after = panel.component.state();
      expect(after.pane).toBe(before.pane);
      expect(after.pane).toBe("sessions");
      expect(after.workspaceIndex).toBe(before.workspaceIndex);
      expect(after.tagFilter).toBe("all");
      expect(after.search).toBe("work");
      expect(panel.render()).toContain("gamma-work");
    } finally {
      panel.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps the previous data silently when a refresh fails, then retries on the next tick", async () => {
    vi.useFakeTimers();
    const first = workspaceRow({ id: "ws-first", displayName: "first-work" });
    const added = workspaceRow({ id: "ws-added", displayName: "added-work" });
    const panel = refreshHarness({
      data: managerData({ workspaces: [first] }),
      reloadImpl: async (call) => {
        if (call === 1) throw new Error("boom reload");
        return managerData({ workspaces: [first, added] });
      },
    });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(panel.render()).toContain("first-work");
      expect(panel.render()).not.toContain("boom reload");
      expect(panel.render()).not.toContain("added-work");
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(panel.reloadCalls).toHaveLength(2);
      expect(panel.render()).toContain("added-work");
    } finally {
      panel.dispose();
      vi.useRealTimers();
    }
  });

  it("does not overlap refreshes, and skips ticks while an action is in flight", async () => {
    vi.useFakeTimers();
    const first = workspaceRow({ id: "ws-first", displayName: "first-work" });
    const reloadResolvers: Array<(data: ManagerData) => void> = [];
    const panel = refreshHarness({
      data: managerData({ workspaces: [first] }),
      reloadImpl: (call) =>
        call === 1
          ? new Promise<ManagerData>((resolve) => {
              reloadResolvers.push(resolve);
            })
          : Promise.resolve(managerData({ workspaces: [first] })),
    });
    try {
      await vi.advanceTimersByTimeAsync(3000);
      await flushMicrotasks();
      expect(panel.reloadCalls).toHaveLength(1);
      reloadResolvers[0]?.(managerData({ workspaces: [first] }));
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(panel.reloadCalls).toHaveLength(2);
    } finally {
      panel.dispose();
      vi.useRealTimers();
    }

    const previewResolvers: Array<
      (result: Awaited<ReturnType<NonNullable<ManagerActions["previewWorktreeRemoval"]>>>) => void
    > = [];
    vi.useFakeTimers();
    const busyPanel = refreshHarness({
      data: managerData({ workspaces: [first] }),
      reloadImpl: async () => managerData({ workspaces: [first] }),
      previewWorktreeRemoval: () =>
        new Promise((resolve) => {
          previewResolvers.push(resolve);
        }),
    });
    try {
      busyPanel.component.handleInput("X");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2000);
      await flushMicrotasks();
      expect(busyPanel.reloadCalls).toHaveLength(0);
      previewResolvers[0]?.({ ok: false, message: "preview refused", token: null });
      await busyPanel.component.settled();
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(busyPanel.reloadCalls).toHaveLength(1);
    } finally {
      busyPanel.dispose();
      vi.useRealTimers();
    }
  });

  it("stops refreshing after dispose() and after the panel closes", async () => {
    vi.useFakeTimers();
    const first = workspaceRow({ id: "ws-first", displayName: "first-work" });
    const panel = refreshHarness({
      data: managerData({ workspaces: [first] }),
      reloadImpl: async () => managerData({ workspaces: [first] }),
    });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(panel.reloadCalls).toHaveLength(1);
      panel.dispose();
      await vi.advanceTimersByTimeAsync(5000);
      await flushMicrotasks();
      expect(panel.reloadCalls).toHaveLength(1);
    } finally {
      panel.dispose();
      vi.useRealTimers();
    }

    vi.useFakeTimers();
    const closing = refreshHarness({
      data: managerData({ workspaces: [first] }),
      reloadImpl: async () => managerData({ workspaces: [first] }),
    });
    try {
      closing.component.handleInput("\u001b");
      expect(closing.closed()).toBe(true);
      await vi.advanceTimersByTimeAsync(3000);
      await flushMicrotasks();
      expect(closing.reloadCalls).toHaveLength(0);
    } finally {
      closing.dispose();
      vi.useRealTimers();
    }
  });
});
