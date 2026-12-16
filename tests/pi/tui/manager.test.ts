import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorkspaceManager, MANAGER_FALLBACK_REASON } from "../../../lib/manager.ts";
import { openRegistry, type Registry } from "../../../lib/registry/index.ts";
import type {
  ManagerComponent,
  ManagerComponentFactory,
  ManagerKeybindings,
  ManagerTui,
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

function runtime() {
  return runtimeState({
    adapter: createStubAdapter(),
    binding: { kind: "primary", primaryPath: join(stateDir, "repo") },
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
    registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId,
        kind: "root",
        provenance: "manual",
        displayName: "feature-work",
        path: workspacePath,
      }).id,
      { lifecycle: "active" },
    );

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
    registry.workspaces.markCreated(
      registry.workspaces.createIntent({
        repositoryId,
        kind: "root",
        provenance: "automatic",
        displayName: "provisional-1",
        path: workspacePath,
      }).id,
      { lifecycle: "active" },
    );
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
    await writeFile(join(workspacePath, "odd/tasks/odd-work.md"), "# Odd work\n", "utf8");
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
