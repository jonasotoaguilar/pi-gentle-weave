import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getGlobalPrStrategyMode,
  getPrStrategyMode,
  setPrStrategyMode,
} from "../../lib/chained-pr/pr-strategy-mode.ts";
import { createPrStrategyPanel } from "../../lib/chained-pr/pr-strategy-panel.ts";
import { registerWorkspaceCommands } from "../../lib/commands.ts";
import { cleanupTempDirs, makeRepo } from "../core/chained-pr/helpers.ts";

let previousGlobalFile: string | undefined;
let globalDir: string;

beforeEach(() => {
  previousGlobalFile = process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
  globalDir = mkdtempSync(join(tmpdir(), "pr-strategy-command-global-"));
  process.env.PI_WORKSPACES_PR_STRATEGY_FILE = join(globalDir, "global.json");
});

afterEach(() => {
  cleanupTempDirs();
  rmSync(globalDir, { recursive: true, force: true });
  if (previousGlobalFile === undefined) delete process.env.PI_WORKSPACES_PR_STRATEGY_FILE;
  else process.env.PI_WORKSPACES_PR_STRATEGY_FILE = previousGlobalFile;
});

interface Notice {
  message: string;
  kind: string | undefined;
}

function setup() {
  const commands = new Map<
    string,
    { description?: string; handler: (args: string, ctx: never) => Promise<void> }
  >();
  const host = {
    registerCommand: (name: string, definition: never) => commands.set(name, definition),
    registerShortcut: () => {},
    sendUserMessage: () => {},
  };
  registerWorkspaceCommands(host as never, { state: () => null });
  return commands;
}

function ctxFor(cwd: string, notices: Notice[], custom?: unknown, hasUI?: boolean) {
  return {
    cwd,
    ...(hasUI === undefined ? {} : { hasUI }),
    ui: {
      notify: (message: string, kind?: string) => notices.push({ message, kind }),
      ...(custom === undefined ? {} : { custom }),
    },
  } as never;
}

describe("/pr-strategy command (S10)", () => {
  it("registers /pr-strategy alongside the workspace commands", () => {
    const commands = setup();
    expect(commands.has("pr-strategy")).toBe(true);
    expect(commands.get("pr-strategy")?.description).toMatch(/pr-strategy|strategy/i);
    expect(commands.get("pr-strategy")?.description ?? "").not.toMatch(/↑↓|\benter\b|\besc\b/);
  });

  it("applies a mode argument directly, persists it and reports it", async () => {
    const { dir } = makeRepo();
    const commands = setup();
    const notices: Notice[] = [];
    await commands.get("pr-strategy")?.handler("single-pr", ctxFor(dir, notices));
    expect(getPrStrategyMode(dir)).toBe("single-pr");
    expect(notices.at(-1)?.message).toContain("mode active: single-pr");
    expect(notices.at(-1)?.kind).toBe("info");
  });

  it("errors on an unknown argument naming the valid modes and changes nothing", async () => {
    const { dir } = makeRepo();
    setPrStrategyMode(dir, "stacked-main");
    const commands = setup();
    const notices: Notice[] = [];
    await commands.get("pr-strategy")?.handler("bogus", ctxFor(dir, notices));
    expect(notices.at(-1)?.kind).toBe("error");
    expect(notices.at(-1)?.message).toContain("ask");
    expect(notices.at(-1)?.message).toContain("single-pr");
    expect(notices.at(-1)?.message).toContain("stacked-main");
    expect(notices.at(-1)?.message).toContain("feature-main");
    expect(getPrStrategyMode(dir)).toBe("stacked-main");
  });

  it("with no argument and no custom UI, reports the active mode in a notice", async () => {
    const { dir } = makeRepo();
    setPrStrategyMode(dir, "feature-main");
    const commands = setup();
    const notices: Notice[] = [];
    await commands.get("pr-strategy")?.handler("", ctxFor(dir, notices));
    expect(notices.map((n) => n.message).join("\n")).toContain("mode active: feature-main");
  });

  it("with NO ctx.ui at all returns the status text from the handler instead of resolving silently (S10 round 7)", async () => {
    const { dir } = makeRepo();
    setPrStrategyMode(dir, "feature-main");
    const commands = setup();
    const handler = commands.get("pr-strategy")?.handler as unknown as (
      args: string,
      ctx: unknown,
    ) => Promise<unknown>;
    const result = await handler("", { cwd: dir });
    expect(String(result)).toContain("mode active: feature-main");
  });

  it("with NO ctx.ui at all and a mode argument applies it and returns the status text (S10 round 7)", async () => {
    const { dir } = makeRepo();
    const commands = setup();
    const handler = commands.get("pr-strategy")?.handler as unknown as (
      args: string,
      ctx: unknown,
    ) => Promise<unknown>;
    const result = await handler("single-pr", { cwd: dir });
    expect(getPrStrategyMode(dir)).toBe("single-pr");
    expect(String(result)).toContain("mode active: single-pr");
  });

  it("with hasUI false never calls ui.custom and reports mode active: ask in a notice (S10 headless)", async () => {
    const { dir } = makeRepo();
    const commands = setup();
    const notices: Notice[] = [];
    let customCalls = 0;
    const custom = () => {
      customCalls += 1;
      return Promise.resolve(undefined);
    };
    await commands.get("pr-strategy")?.handler("", ctxFor(dir, notices, custom, false));
    expect(customCalls).toBe(0);
    expect(notices[0]?.message).toContain("mode active: ask");
  });

  it("with no argument opens the selector panel in the input slot; enter applies the selection", async () => {
    const { dir } = makeRepo();
    const commands = setup();
    const notices: Notice[] = [];
    let component: {
      render(width: number): string[];
      handleInput(data: string): void;
      dispose(): void;
    } | null = null;
    let doneFn: ((value?: unknown) => void) | null = null;
    const custom = (factory: unknown) =>
      new Promise<unknown>((resolve) => {
        doneFn = (value?: unknown) => resolve(value);
        component = (
          factory as (
            tui: unknown,
            theme: unknown,
            kb: unknown,
            done: (v?: unknown) => void,
          ) => typeof component
        )({ terminal: { rows: 30 } }, undefined, undefined, doneFn as never);
      });
    const pending = commands.get("pr-strategy")?.handler("", ctxFor(dir, notices, custom));
    // Let the handler reach the custom factory.
    for (let i = 0; i < 100 && component === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(component).not.toBeNull();
    const rendered = (component as unknown as { render(w: number): string[] })
      .render(90)
      .join("\n");
    expect(rendered).toContain("PR strategy");
    // Superseded by round-9 UI feedback: rows carry the short labels like
    // /odd-tracked; the raw slug appears only in the `mode:` status line.
    expect(rendered).toContain("mode: ask");
    expect(rendered).toContain("Ask");
    expect(rendered).toContain("Single PR");
    expect(rendered).toContain("Stacked to main");
    expect(rendered).toContain("Feature branch chain");
    // Current mode (ask, the default) is marked.
    expect(rendered).toMatch(/Ask[^\n]*(active|current)|▸[^\n]*Ask/);
    const panel = component as unknown as { handleInput(data: string): void };
    panel.handleInput("\u001b[B"); // down -> single-pr
    panel.handleInput("j"); // down -> stacked-main
    panel.handleInput("\r"); // enter
    await pending;
    expect(getPrStrategyMode(dir)).toBe("stacked-main");
    expect(notices.map((n) => n.message).join("\n")).toContain("mode active: stacked-main");
    expect(doneFn).not.toBeNull();
  });

  it("looks like the /odd-tracked selector: frame, mode status, short labels, legend (round 9)", () => {
    const theme = {
      fg: (_role: string, text: string) => text,
      bg: (role: string, text: string) =>
        role === "selectedBg" ? `\u001b[48;5;1m${text}\u001b[0m` : text,
      bold: (text: string) => text,
    };
    const panel = createPrStrategyPanel({ mode: "ask", theme });
    const lines = panel.render(80);
    const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
    const plain = (line: string) => line.replace(ansi, "");
    // Title row carries the title and `esc` at the right, like /odd-tracked.
    expect(plain(lines[0] ?? "")).toContain("PR strategy");
    expect(plain(lines[0] ?? "")).toContain("esc");
    expect(plain(lines[0] ?? "").endsWith("╮")).toBe(true);
    expect(plain(lines.at(-1) ?? "").startsWith("╰")).toBe(true);
    // Status line shows the current mode by its raw name.
    expect(lines.map(plain).join("\n")).toContain("mode: ask");
    for (const label of ["Ask", "Single PR", "Stacked to main", "Feature branch chain"]) {
      expect(lines.map(plain).join("\n")).toContain(label);
    }
    // Selected row: ▸ marker on a full-width highlight band.
    const selected = lines.find((line) => plain(line).includes("▸")) ?? "";
    expect(plain(selected)).toContain("▸ Ask");
    expect([...plain(selected)].length).toBe(80);
    // S16: the arrows are always labelled; at 80 columns the legend compacts to its short spellings.
    expect(plain(lines.at(-2) ?? "")).toContain(
      "↑↓ navigate · enter project · d global · x clear · esc cancel",
    );
    panel.dispose();
  });

  it("blank separator row sits between the last option and the legend", () => {
    const panel = createPrStrategyPanel({ mode: "ask" });
    const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
    const rows = panel.render(90).map((line) => line.replace(ansi, ""));
    const legendAt = rows.findIndex((line) => line.includes("esc cancel"));
    expect(legendAt).toBeGreaterThan(0);
    expect(rows[legendAt - 1]).toMatch(/^│\s+│$/);
    panel.dispose();
  });

  it("renders the four mode names only, with no decision-rule prose (S12 round 8)", () => {
    const panel = createPrStrategyPanel({ mode: "ask" });
    const rendered = panel.render(200).join("\n");
    // Superseded by round-9 UI feedback: rows show the short labels; the
    // only raw slug left visible is the current mode in the status line.
    expect(rendered).toContain("mode: ask");
    for (const label of ["Ask", "Single PR", "Stacked to main", "Feature branch chain"]) {
      expect(rendered).toContain(label);
    }
    expect(rendered).not.toContain("single-pr");
    expect(rendered).not.toContain("stacked-main");
    expect(rendered).not.toContain("feature-main");
    expect(rendered).not.toContain("chain candidate asks the user");
    expect(rendered).not.toContain("single-pr always offered");
    expect(rendered).not.toContain("always single-pr, even for a chain candidate");
    expect(rendered).not.toContain("chain candidate uses stacked-to-main");
    expect(rendered).not.toContain("chain candidate uses feature-branch-chain");
    expect(rendered).not.toContain("otherwise single-pr");
    panel.dispose();
  });

  it("global subcommand sets the user-wide default that new repos inherit", async () => {
    const one = makeRepo();
    const commands = setup();
    const notices: Notice[] = [];
    await commands.get("pr-strategy")?.handler("global feature-main", ctxFor(one.dir, notices));
    expect(notices.at(-1)?.kind).toBe("info");
    expect(notices.at(-1)?.message).toContain("global default: feature-main");
    expect(getGlobalPrStrategyMode()).toBe("feature-main");
    // No per-repo file was written: the repo inherits the global default.
    expect(getPrStrategyMode(one.dir)).toBe("feature-main");
    const two = makeRepo();
    expect(getPrStrategyMode(two.dir)).toBe("feature-main");
  });

  it("a project override wins over the global default and reset clears it", async () => {
    const { dir } = makeRepo();
    const commands = setup();
    const notices: Notice[] = [];
    await commands.get("pr-strategy")?.handler("global stacked-main", ctxFor(dir, notices));
    await commands.get("pr-strategy")?.handler("single-pr", ctxFor(dir, notices));
    expect(notices.at(-1)?.message).toContain("mode active: single-pr");
    expect(getPrStrategyMode(dir)).toBe("single-pr");
    await commands.get("pr-strategy")?.handler("reset", ctxFor(dir, notices));
    expect(notices.at(-1)?.kind).toBe("info");
    expect(notices.at(-1)?.message).toContain("project override cleared");
    expect(notices.at(-1)?.message).toContain("mode active: stacked-main");
    expect(getPrStrategyMode(dir)).toBe("stacked-main");
    // A second reset with no override says so and keeps the global default.
    await commands.get("pr-strategy")?.handler("reset", ctxFor(dir, notices));
    expect(notices.at(-1)?.kind).toBe("info");
    expect(notices.at(-1)?.message).toContain("no project override");
    expect(getPrStrategyMode(dir)).toBe("stacked-main");
  });

  it("global without a valid mode is a usage error and writes nothing", async () => {
    const { dir } = makeRepo();
    const commands = setup();
    const notices: Notice[] = [];
    for (const args of ["global", "global bogus"]) {
      await commands.get("pr-strategy")?.handler(args, ctxFor(dir, notices));
      expect(notices.at(-1)?.kind).toBe("error");
      expect(notices.at(-1)?.message).toContain("usage: /pr-strategy global <mode>");
      expect(notices.at(-1)?.message).toContain("feature-main");
    }
    expect(getGlobalPrStrategyMode()).toBe("ask");
  });

  it("panel shows the mode source, d sets the global default and x clears the project override", async () => {
    const waitFor = async (ready: () => boolean) => {
      for (let i = 0; i < 100 && !ready(); i += 1) await new Promise((r) => setTimeout(r, 5));
    };
    const calls: string[] = [];
    const panel = createPrStrategyPanel({
      mode: "single-pr",
      modeSource: "project",
      globalMode: "feature-main",
      applyGlobalMode: async (mode) => {
        calls.push(`global:${mode}`);
        return { ok: true, message: `pr-strategy: global default: ${mode}` };
      },
      clearProjectMode: async () => {
        calls.push("clear");
        return { ok: true, message: "pr-strategy: project override cleared" };
      },
    });
    const out = panel.render(90).join("\n");
    expect(out).toContain("source: project override");
    expect(out).toContain("global: feature-main");
    expect(out).toContain("d global default");
    expect(out).toContain("x clear override");
    panel.handleInput("d");
    await waitFor(() => calls.length >= 1);
    expect(calls[0]).toBe("global:single-pr");
    panel.dispose();
    const clearing = createPrStrategyPanel({
      mode: "single-pr",
      modeSource: "project",
      clearProjectMode: async () => {
        calls.push("clear");
        return "pr-strategy: project override cleared";
      },
    });
    clearing.handleInput("x");
    await waitFor(() => calls.length >= 2);
    expect(calls[1]).toBe("clear");
    clearing.dispose();
    const globalPanel = createPrStrategyPanel({
      mode: "feature-main",
      modeSource: "global",
      globalMode: "feature-main",
    });
    expect(globalPanel.render(90).join("\n")).toContain("source: global default");
    globalPanel.dispose();
    const barePanel = createPrStrategyPanel({
      mode: "ask",
      modeSource: "default",
      globalMode: "ask",
    });
    expect(barePanel.render(90).join("\n")).toContain("source: built-in default");
    barePanel.dispose();
  });

  it("with no argument opens the selector panel wired to the global default and override reset", async () => {
    const { dir } = makeRepo();
    const commands = setup();
    const notices: Notice[] = [];
    const openPanel = async (keys: string[]) => {
      let component: {
        render(width: number): string[];
        handleInput(data: string): void;
        dispose(): void;
      } | null = null;
      const custom = (factory: unknown) =>
        new Promise<unknown>((resolve) => {
          component = (
            factory as (
              tui: unknown,
              theme: unknown,
              kb: unknown,
              done: (v?: unknown) => void,
            ) => typeof component
          )({ terminal: { rows: 40 } }, undefined, undefined, (v?: unknown) => resolve(v));
        });
      const running = commands.get("pr-strategy")?.handler("", ctxFor(dir, notices, custom));
      for (let i = 0; i < 100 && component === null; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const view = component as unknown as { handleInput(data: string): void };
      for (const key of keys) view.handleInput(key);
      await running;
    };
    // Moving to Single PR and pressing d sets the user-wide default, not the repo.
    await openPanel(["\u001b[B", "d"]);
    expect(getGlobalPrStrategyMode()).toBe("single-pr");
    expect(getPrStrategyMode(dir)).toBe("single-pr");
    // A project override wins over the global default until x clears it.
    await commands.get("pr-strategy")?.handler("stacked-main", ctxFor(dir, notices));
    expect(getPrStrategyMode(dir)).toBe("stacked-main");
    await openPanel(["x"]);
    expect(getPrStrategyMode(dir)).toBe("single-pr");
    expect(notices.map((n) => n.message).join("\n")).toContain("project override cleared");
  });

  it("esc cancels the panel without changing the mode", async () => {
    const { dir } = makeRepo();
    setPrStrategyMode(dir, "single-pr");
    const commands = setup();
    const notices: Notice[] = [];
    let component: { handleInput(data: string): void } | null = null;
    const custom = (factory: unknown) =>
      new Promise<unknown>((resolve) => {
        component = (
          factory as (
            tui: unknown,
            theme: unknown,
            kb: unknown,
            done: (v?: unknown) => void,
          ) => { handleInput(data: string): void }
        )({ terminal: { rows: 30 } }, undefined, undefined, (v?: unknown) => resolve(v));
      });
    const pending = commands.get("pr-strategy")?.handler("", ctxFor(dir, notices, custom));
    for (let i = 0; i < 100 && component === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    (component as unknown as { handleInput(data: string): void }).handleInput("\u001b");
    await pending;
    expect(getPrStrategyMode(dir)).toBe("single-pr");
  });
});
