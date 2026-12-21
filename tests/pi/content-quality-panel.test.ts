import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerWorkspaceCommands, setOddTrackedTuiLoader } from "../../lib/commands.ts";
import {
  CONTENT_QUALITY_EXCLUDE_MARKER_OFF,
  CONTENT_QUALITY_EXCLUDE_MARKER_ON,
  readContentQualityToggle,
} from "../../lib/content-quality/toggle.ts";
import {
  type ContentQualityPanelOutcome,
  createContentQualityPanel,
} from "../../lib/content-quality-panel.ts";
import { commitAll, createHarness, git, writeFileAt } from "../core/git/helpers.ts";
import { helpers, theme as plainTheme, stripAnsi } from "../files/helpers.ts";

// Panel component tests: skills-panel palette, status rows, focus keys,
// enter applies/closes/notifies, esc/ctrl+c cancels without marker writes,
// plus the /content-quality -> ctx.ui.custom wiring against a real repo.

let prevGlobal: string | undefined;
let prevNoSystem: string | undefined;
let previousGlobalFile: string | undefined;
let globalDir: string;
beforeAll(() => {
  prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  previousGlobalFile = process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  globalDir = mkdtempSync(join(tmpdir(), "content-quality-panel-global-"));
  process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE = join(globalDir, "global.json");
  setOddTrackedTuiLoader(async () => helpers);
});
afterAll(() => {
  setOddTrackedTuiLoader(null);
  if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
  rmSync(globalDir, { recursive: true, force: true });
  if (previousGlobalFile === undefined) delete process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE;
  else process.env.PI_WORKSPACES_CONTENT_QUALITY_FILE = previousGlobalFile;
});

const markerTheme = {
  fg: (role: string, text: string) => `<${role}>${text}</>`,
  bg: (role: string, text: string) => `<bg:${role}>${text}</>`,
  bold: (text: string) => `<b>${text}</b>`,
};

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 0));
}

function makePanel(overrides: Record<string, unknown> = {}) {
  const applied: string[] = [];
  const notes: Array<{ text: string; kind?: string | undefined }> = [];
  let closes = 0;
  const panel = createContentQualityPanel({
    status: { effective: "off", source: "default off", marker: "never" },
    theme: plainTheme,
    helpers,
    rowsAvailable: () => 12,
    requestRender: () => {},
    applyAction: async (action: "on" | "off") => {
      applied.push(action);
      return {
        ok: true,
        message:
          action === "on"
            ? "content-quality: hooks on for this repository (per-repo marker on; overrides config)"
            : "content-quality: hooks off for this repository (per-repo marker off; overrides config)",
        kind: "info" as const,
      } satisfies ContentQualityPanelOutcome;
    },
    notify: (text: string, kind?: "info" | "warning" | "error") => notes.push({ text, kind }),
    onClose: () => {
      closes += 1;
    },
    ...overrides,
  });
  return { panel, applied, notes, closes: () => closes };
}

function text(panel: ReturnType<typeof createContentQualityPanel>, width = 90): string {
  return panel
    .render(width)
    .map((line) => stripAnsi(line))
    .join("\n");
}

describe("content-quality panel rendering", () => {
  it("frame top with title and esc, status and detail rows, both options and legend", () => {
    const { panel } = makePanel();
    const out = text(panel);
    expect(out).toContain("╭─ Content quality");
    expect(out).toContain("esc");
    expect(out).toContain("╰");
    expect(out).toContain("hooks: off (default)");
    expect(out).toContain("source: default off");
    expect(out).toContain("Enable comment quality hooks for this repository");
    expect(out).toContain("Disable comment quality hooks for this repository");
    expect(out).toContain(
      "↑↓ navigate · enter project · d global default · x clear override · esc cancel",
    );
    expect(out).not.toContain("move");
  });

  it("status row for on from a per-repo marker, with source detail", () => {
    const { panel } = makePanel({
      status: { effective: "on", source: "per-repo marker on", marker: "on" },
    });
    const out = text(panel);
    expect(out).toContain("hooks: on");
    expect(out).toContain("source: per-repo marker on");
  });

  it("status row for off from a per-repo marker", () => {
    const { panel } = makePanel({
      status: { effective: "off", source: "per-repo marker off", marker: "off" },
    });
    const out = text(panel);
    expect(out).toContain("hooks: off (per-repo marker)");
    expect(out).toContain("source: per-repo marker off");
  });

  it("status row for on from project config", () => {
    const { panel } = makePanel({
      status: { effective: "on", source: "project config", marker: "never" },
    });
    const out = text(panel);
    expect(out).toContain("hooks: on");
    expect(out).toContain("source: project config");
  });

  it("theme roles: border frame, customMessageLabel+bold title, accent+bold esc, selectedBg band with ▸ on the focused row", () => {
    const { panel } = makePanel({ theme: markerTheme });
    const rows = panel.render(300).join("\n");
    expect(rows).toContain(`<border>╭─</>`);
    expect(rows).toContain(`<b><customMessageLabel>Content quality</></b>`);
    expect(rows).toContain(`<b><accent>esc</></b>`);
    expect(rows).toContain(`<bg:selectedBg>`);
    expect(rows).toContain("▸");
    const focusedLine = rows.split("\n").find((l) => l.includes("▸")) ?? "";
    expect(focusedLine).toContain("Enable comment quality hooks for this repository");
    expect(focusedLine).toContain("<bg:selectedBg>");
    const other = rows.split("\n").find((l) => l.includes("Disable comment quality hooks")) ?? "";
    expect(other).not.toContain("<bg:selectedBg>");
  });

  it("compact fixed height within rowsAvailable, and blank separator row present at full size", () => {
    const { panel } = makePanel();
    const rows = panel.render(90);
    expect(rows.length).toBeLessThanOrEqual(12);
    expect(rows.length).toBeGreaterThanOrEqual(6);
    const plain = rows.map((l) => stripAnsi(l));
    // A blank row sits between the detail row and the options.
    const detailAt = plain.findIndex((l) => l.includes("source: default off"));
    expect(detailAt).toBeGreaterThanOrEqual(0);
    expect(plain[detailAt + 1]).toMatch(/^│\s+│$/);
  });

  it("blank separator row sits between the last option and the legend", () => {
    const { panel } = makePanel();
    const rows = panel.render(90).map((line) => stripAnsi(line));
    const legendAt = rows.findIndex((line) => line.includes("esc cancel"));
    expect(legendAt).toBeGreaterThan(0);
    expect(rows[legendAt - 1]).toMatch(/^│\s+│$/);
  });

  it("d sets the global default and x clears the override through their callbacks", async () => {
    const calls: string[] = [];
    const panel = createContentQualityPanel({
      status: { effective: "on", source: "per-repo marker on · global: off", marker: "on" },
      theme: plainTheme,
      helpers,
      applyGlobalAction: async (action: "on" | "off") => {
        calls.push(`global:${action}`);
        return { ok: true, message: `content-quality: global default ${action}` };
      },
      clearOverride: async () => {
        calls.push("clear");
        return { ok: true, message: "content-quality: removed the per-repo marker" };
      },
      notify: () => {},
    });
    panel.handleInput("d");
    for (let i = 0; i < 100 && calls.length < 1; i += 1) await flush();
    expect(calls[0]).toBe("global:on");
    panel.dispose();
    const clearing = createContentQualityPanel({
      status: { effective: "on", source: "per-repo marker on", marker: "on" },
      theme: plainTheme,
      helpers,
      clearOverride: async () => {
        calls.push("clear");
        return "content-quality: removed the per-repo marker";
      },
    });
    clearing.handleInput("x");
    for (let i = 0; i < 100 && calls.length < 2; i += 1) await flush();
    expect(calls[1]).toBe("clear");
    clearing.dispose();
  });

  it("shrinks within a small row budget, keeping frame, status and both options", () => {
    const { panel } = makePanel({ rowsAvailable: () => 6 });
    const rows = panel.render(90);
    expect(rows.length).toBeLessThanOrEqual(6);
    const out = rows.map((l) => stripAnsi(l)).join("\n");
    expect(out).toContain("Content quality");
    expect(out).toContain("hooks: off");
    expect(out).toContain("Enable comment quality hooks for this repository");
    expect(out).toContain("Disable comment quality hooks for this repository");
  });

  it("narrow width shows the enlarge-terminal guard instead of a broken frame", () => {
    const { panel } = makePanel();
    const rows = panel.render(12).map((l) => stripAnsi(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("Content");
    expect(rows[0]).not.toContain("hooks:");
  });
});

describe("content-quality panel keys", () => {
  it("↑↓ and j/k move focus between the two options, clamped at the ends", () => {
    const { panel } = makePanel();
    const focusedLabel = () =>
      text(panel)
        .split("\n")
        .find((l) => l.includes("▸")) ?? "";
    expect(focusedLabel()).toContain("Enable");
    panel.handleInput("\u001b[B"); // down arrow
    expect(focusedLabel()).toContain("Disable");
    panel.handleInput("\u001b[B"); // clamped
    expect(focusedLabel()).toContain("Disable");
    panel.handleInput("k");
    expect(focusedLabel()).toContain("Enable");
    panel.handleInput("j");
    expect(focusedLabel()).toContain("Disable");
    panel.handleInput("\u001b[A"); // up arrow
    expect(focusedLabel()).toContain("Enable");
    panel.handleInput("k"); // clamped
    expect(focusedLabel()).toContain("Enable");
  });

  it("enter applies the focused action, closes and notifies with the result", async () => {
    const { panel, applied, notes, closes } = makePanel();
    panel.handleInput("j"); // focus Disable
    panel.handleInput("\r");
    await flush();
    expect(applied).toEqual(["off"]);
    expect(closes()).toBe(1);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain("hooks off");
    expect(notes[0]?.kind).toBe("info");
  });

  it("enter on Enable applies on", async () => {
    const { panel, applied, notes, closes } = makePanel();
    panel.handleInput("\r");
    await flush();
    expect(applied).toEqual(["on"]);
    expect(closes()).toBe(1);
    expect(notes[0]?.text).toContain("hooks on");
  });

  it("esc cancels without applying or notifying", async () => {
    const { panel, applied, notes, closes } = makePanel();
    panel.handleInput("\u001b");
    await flush();
    expect(applied).toEqual([]);
    expect(notes).toEqual([]);
    expect(closes()).toBe(1);
  });

  it("ctrl+c cancels without applying or notifying", async () => {
    const { panel, applied, notes, closes } = makePanel();
    panel.handleInput("\u0003");
    await flush();
    expect(applied).toEqual([]);
    expect(notes).toEqual([]);
    expect(closes()).toBe(1);
  });

  it("key-release input is ignored", async () => {
    const { panel, applied, notes, closes } = makePanel({
      helpers: { ...helpers, isKeyRelease: () => true },
    });
    panel.handleInput("\r");
    panel.handleInput("j");
    await flush();
    expect(applied).toEqual([]);
    expect(notes).toEqual([]);
    expect(closes()).toBe(0);
  });
});

describe("content-quality command wiring via ctx.ui.custom", () => {
  const harness = createHarness();
  let repo = "";
  beforeEach(async () => {
    repo = (await harness.repo()).repo;
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
  });
  afterEach(async () => {
    await harness.cleanup();
  });

  interface Mount {
    component: { render(w: number): string[]; handleInput(d: string): void; dispose?: () => void };
    options: unknown;
    doneCalls: number;
  }

  function setup(deps: Record<string, unknown> = {}) {
    const handlers = new Map<string, (a: string, c: never) => Promise<void>>();
    const descriptions = new Map<string, string>();
    const toggles: Array<{ cwd: string; marker: string }> = [];
    registerWorkspaceCommands(
      {
        registerCommand: (
          name: string,
          def: { description?: string; handler: (a: string, c: never) => Promise<void> },
        ) => {
          handlers.set(name, def.handler);
          descriptions.set(name, def.description ?? "");
        },
      } as never,
      {
        state: () => null,
        onContentQualityToggle: (cwd: string, marker: string) => {
          toggles.push({ cwd, marker });
        },
        ...deps,
      } as never,
    );
    const handler = handlers.get("content-quality");
    if (!handler) throw new Error("content-quality not registered");
    const mounts: Mount[] = [];
    const notes: Array<{ kind?: string | undefined; message: string }> = [];
    const tui = { terminal: { rows: 40 }, requestRender: () => {} };
    const ctx = {
      cwd: repo,
      ui: {
        notify: (message: string, kind?: string) => notes.push({ kind, message }),
        custom: (factory: unknown, ...rest: unknown[]) =>
          new Promise((resolve) => {
            const mount: Mount = { component: undefined as never, options: rest[0], doneCalls: 0 };
            mount.component = (
              factory as (
                t: unknown,
                th: unknown,
                k: unknown,
                d: (v: unknown) => void,
              ) => Mount["component"]
            )(tui, plainTheme, {}, (v: unknown) => {
              mount.doneCalls += 1;
              resolve(v);
            });
            mounts.push(mount);
          }),
      },
    };
    return { handler, mounts, notes, toggles, descriptions, ctx };
  }

  async function waitFor(pred: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("timed out waiting");
  }

  async function excludeText(): Promise<string> {
    const marker = await readContentQualityToggle(repo);
    if (marker.excludePath === undefined) return "";
    return readFile(marker.excludePath, "utf8").catch(() => "");
  }

  it("registers /content-quality with a description mentioning the selector and direct modes, without keybindings", () => {
    const { descriptions } = setup();
    const description = descriptions.get("content-quality") ?? "";
    expect(description).toContain("on|off|reset|status");
    expect(description).toContain("info/exclude marker");
    expect(description).not.toMatch(/↑↓|\benter\b|\besc\b/);
  });

  it("no args mounts in the input slot with the current effective status; Enable writes the marker, notifies and refreshes the session gate", async () => {
    const { handler, mounts, notes, toggles, ctx } = setup();
    const running = handler("", ctx as never);
    await waitFor(() => mounts.length >= 1);
    const mount = mounts[0] as Mount;
    expect(mount.options).toBeUndefined();
    const out = mount.component
      .render(90)
      .map((l) => stripAnsi(l))
      .join("\n");
    expect(out).toContain("Content quality");
    expect(out).toContain("hooks: off (default)");
    expect(out).toContain("source: default off");
    mount.component.handleInput("\r"); // Enable is focused
    await running;
    await flush();
    expect(mount.doneCalls).toBe(1);
    expect(await excludeText()).toContain(CONTENT_QUALITY_EXCLUDE_MARKER_ON);
    expect(notes.some((n) => n.message.includes("hooks on"))).toBe(true);
    expect(toggles.at(-1)).toEqual({ cwd: repo, marker: "on" });
    expect(await git(repo, ["status", "--porcelain"])).toBe("");
  });

  it("whitespace-only args also open the panel", async () => {
    const { handler, mounts, ctx } = setup();
    const running = handler("   ", ctx as never);
    await waitFor(() => mounts.length >= 1);
    const mount = mounts[0] as Mount;
    mount.component.handleInput("\u001b");
    await running;
    expect(mount.doneCalls).toBe(1);
  });

  it("selecting Disable writes the off marker", async () => {
    const { handler, mounts, notes, toggles, ctx } = setup({
      contentQualityInfo: () => ({ configEnabled: true, configSource: "global config" }),
    });
    const running = handler("", ctx as never);
    await waitFor(() => mounts.length >= 1);
    const mount = mounts[0] as Mount;
    const out = mount.component
      .render(90)
      .map((l) => stripAnsi(l))
      .join("\n");
    expect(out).toContain("hooks: on");
    expect(out).toContain("source: global config");
    mount.component.handleInput("j");
    mount.component.handleInput("\r");
    await running;
    await flush();
    expect(await excludeText()).toContain(CONTENT_QUALITY_EXCLUDE_MARKER_OFF);
    expect(notes.some((n) => n.message.includes("hooks off"))).toBe(true);
    expect(toggles.at(-1)).toEqual({ cwd: repo, marker: "off" });
  });

  it("esc in the mounted panel writes nothing and notifies nothing", async () => {
    const { handler, mounts, notes, ctx } = setup();
    const running = handler("", ctx as never);
    await waitFor(() => mounts.length >= 1);
    const mount = mounts[0] as Mount;
    mount.component.handleInput("\u001b");
    await running;
    expect(mount.doneCalls).toBe(1);
    expect(notes).toEqual([]);
    expect(await excludeText()).not.toContain("content-quality:");
    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
  });

  it("outside a git repo it notifies an error without opening the panel", async () => {
    const plain = join(repo, "..", "plain-outside-cq");
    const { handler, mounts, notes } = setup();
    const ctx = {
      cwd: plain,
      ui: {
        notify: (message: string, kind?: string) => notes.push({ kind, message }),
        custom: () => new Promise(() => {}),
      },
    };
    await handler("", ctx as never);
    expect(mounts).toHaveLength(0);
    expect(notes.some((n) => n.kind === "error")).toBe(true);
    expect(notes.at(-1)?.message).toContain("not a git repository");
  });

  it("a host without ui.custom gets the text status notice and writes nothing", async () => {
    const { handler, notes } = setup();
    const ctx = {
      cwd: repo,
      ui: { notify: (m: string, k?: string) => notes.push({ kind: k, message: m }) },
    };
    await handler("", ctx as never);
    expect(notes.at(-1)?.kind).toBe("info");
    expect(notes.at(-1)?.message).toContain("hooks off");
    expect(notes.at(-1)?.message).toContain("source: default off");
    expect(await excludeText()).not.toContain("content-quality:");
  });

  it("status remains a text notice even when custom UI is available", async () => {
    const { handler, mounts, notes, ctx } = setup();
    await handler("status", ctx as never);
    expect(mounts).toHaveLength(0);
    expect(notes.at(-1)?.message).toContain("content-quality: hooks off");
    expect(notes.at(-1)?.message).toContain("/content-quality on|off|reset");
  });
});
