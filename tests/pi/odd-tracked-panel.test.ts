import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { registerWorkspaceCommands, setOddTrackedTuiLoader } from "../../lib/commands.ts";
import { createOddTrackedPanel, type OddTrackedPanelOutcome } from "../../lib/odd-tracked-panel.ts";
import { commitAll, createHarness, git, writeFileAt } from "../core/git/helpers.ts";
import { helpers, theme as plainTheme, stripAnsi } from "../files/helpers.ts";

// Panel component tests: skills-panel palette, status rows, focus keys,
// enter applies/closes/notifies, esc/ctrl+c cancels without git writes, plus
// the /odd-tracked -> ctx.ui.custom wiring against a real repo.

let prevGlobal: string | undefined;
let prevNoSystem: string | undefined;
beforeAll(() => {
  prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  setOddTrackedTuiLoader(async () => helpers);
});
afterAll(() => {
  setOddTrackedTuiLoader(null);
  if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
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
  const panel = createOddTrackedPanel({
    status: { state: "on" },
    theme: plainTheme,
    helpers,
    rowsAvailable: () => 12,
    requestRender: () => {},
    applyAction: async (action: "on" | "off") => {
      applied.push(action);
      return {
        ok: true,
        message:
          action === "off" ? "versioning: off (disabled for this repository)" : "versioning: on",
        kind: "info" as const,
      } satisfies OddTrackedPanelOutcome;
    },
    notify: (text: string, kind?: "info" | "warning" | "error") => notes.push({ text, kind }),
    onClose: () => {
      closes += 1;
    },
    ...overrides,
  });
  return { panel, applied, notes, closes: () => closes };
}

function text(panel: ReturnType<typeof createOddTrackedPanel>, width = 90): string {
  return panel
    .render(width)
    .map((line) => stripAnsi(line))
    .join("\n");
}

describe("odd-tracked panel rendering (S1/S5)", () => {
  it("status row for on, both options, framed title and legend", () => {
    const { panel } = makePanel();
    const out = text(panel);
    expect(out).toContain("╭─ ODD versioning");
    expect(out).toContain("esc");
    expect(out).toContain("╰");
    expect(out).toContain("versioning: on");
    expect(out).toContain("Enable odd versioning for this repository");
    expect(out).toContain("Disable odd versioning for this repository");
    expect(out).toContain("↑↓ navigate · enter select · esc cancel");
    expect(out).not.toContain("move");
  });

  it("status row for off", () => {
    const { panel } = makePanel({ status: { state: "off" } });
    expect(text(panel)).toContain("versioning: off (disabled for this repository)");
  });

  it("status row for never (ignored by gitignore) with policy detail", () => {
    const { panel } = makePanel({
      status: {
        state: "never",
        detail: "ignored by project .gitignore (/some/repo/.gitignore)",
      },
    });
    const out = text(panel);
    expect(out).toContain("versioning: never (ignored by gitignore)");
    expect(out).toContain(".gitignore");
    expect(out).toContain("Enable odd versioning for this repository");
  });

  it("theme roles: border frame, customMessageLabel+bold title, accent+bold esc, selectedBg band with ▸ on the focused row", () => {
    const { panel } = makePanel({ theme: markerTheme });
    const rows = panel.render(300).join("\n");
    expect(rows).toContain(`<border>╭─</>`);
    expect(rows).toContain(`<b><customMessageLabel>ODD versioning</></b>`);
    expect(rows).toContain(`<b><accent>esc</></b>`);
    expect(rows).toContain(`<bg:selectedBg>`);
    expect(rows).toContain("▸");
    // Focused row is Enable initially: the band wraps its label.
    const focusedLine = rows.split("\n").find((l) => l.includes("▸")) ?? "";
    expect(focusedLine).toContain("Enable odd versioning for this repository");
    expect(focusedLine).toContain("<bg:selectedBg>");
    // Companion row (Disable) is not in the band.
    const other = rows.split("\n").find((l) => l.includes("Disable odd versioning")) ?? "";
    expect(other).not.toContain("<bg:selectedBg>");
  });

  it("blank separator row sits between the last option and the legend", () => {
    const { panel } = makePanel();
    const rows = panel.render(90).map((line) => stripAnsi(line));
    const legendAt = rows.findIndex((line) =>
      line.includes("↑↓ navigate · enter select · esc cancel"),
    );
    expect(legendAt).toBeGreaterThan(0);
    expect(rows[legendAt - 1]).toMatch(/^│\s+│$/);
  });

  it("compact fixed height within rowsAvailable", () => {
    const { panel } = makePanel();
    const rows = panel.render(90);
    expect(rows.length).toBeLessThanOrEqual(12);
    expect(rows.length).toBeGreaterThanOrEqual(6);
  });
});

describe("odd-tracked panel keys (S5)", () => {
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
    expect(notes[0]?.text).toContain("versioning: off");
    expect(notes[0]?.kind).toBe("info");
  });

  it("enter on Enable applies on", async () => {
    const { panel, applied, notes, closes } = makePanel();
    panel.handleInput("\r");
    await flush();
    expect(applied).toEqual(["on"]);
    expect(closes()).toBe(1);
    expect(notes[0]?.text).toBe("versioning: on");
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
});

describe("odd-tracked command wiring via ctx.ui.custom (S1/S4/S5)", () => {
  const harness = createHarness();
  let repo = "";
  beforeEach(async () => {
    repo = (await harness.repo()).repo;
  });
  afterEach(async () => {
    await harness.cleanup();
  });

  interface Mount {
    component: { render(w: number): string[]; handleInput(d: string): void; dispose?: () => void };
    options: unknown;
    doneCalls: number;
  }

  function setup() {
    const handlers = new Map<string, (a: string, c: never) => Promise<void>>();
    registerWorkspaceCommands(
      {
        registerCommand: (name: string, def: { handler: (a: string, c: never) => Promise<void> }) =>
          handlers.set(name, def.handler),
      } as never,
      { state: () => null },
    );
    const handler = handlers.get("odd-tracked");
    if (!handler) throw new Error("odd-tracked not registered");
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
    return { handler, mounts, notes, ctx };
  }

  async function waitFor(pred: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("timed out waiting");
  }

  it("registers /odd-tracked with a clear description", () => {
    const descriptions = new Map<string, string>();
    registerWorkspaceCommands(
      {
        registerCommand: (name: string, def: { description?: string }) =>
          descriptions.set(name, def.description ?? ""),
      } as never,
      { state: () => null },
    );
    expect(descriptions.get("odd-tracked") ?? "").toContain("odd/");
    expect(descriptions.get("odd-tracked") ?? "").not.toMatch(/↑↓|\benter\b|\besc\b/);
  });

  it("mounts in the input slot (custom with no options), enter on Disable untracks odd and notifies", async () => {
    await writeFileAt(repo, "odd/tasks/f.md", "# F\n");
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "versioned");
    const { handler, mounts, notes, ctx } = setup();
    const running = handler("", ctx as never);
    await waitFor(() => mounts.length >= 1);
    const mount = mounts[0] as Mount;
    expect(mount.options).toBeUndefined();
    const out = mount.component
      .render(90)
      .map((l) => stripAnsi(l))
      .join("\n");
    expect(out).toContain("versioning: on");
    mount.component.handleInput("j");
    mount.component.handleInput("\r");
    await running;
    await flush();
    expect(mount.doneCalls).toBe(1);
    expect(notes.some((n) => n.message.includes("versioning: off"))).toBe(true);
    expect(await git(repo, ["ls-files", "--", "odd"])).toBe("");
    const exclude = await readFile(join(repo, ".git/info/exclude"), "utf8").catch(() => "");
    expect(exclude).toContain("/odd/");
  });

  it("esc in the mounted panel makes no git change", async () => {
    await writeFileAt(repo, "odd/tasks/f.md", "# F\n");
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "versioned");
    const { handler, mounts, notes, ctx } = setup();
    const running = handler("", ctx as never);
    await waitFor(() => mounts.length >= 1);
    const mount = mounts[0] as Mount;
    mount.component.handleInput("\u001b");
    await running;
    expect(mount.doneCalls).toBe(1);
    expect(notes.some((n) => n.message.includes("off"))).toBe(false);
    expect(await git(repo, ["ls-files", "--", "odd"])).toContain("odd/tasks/f.md");
    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
  });

  it("without custom UI it falls back to a notify and writes nothing", async () => {
    await writeFileAt(repo, "README.md", "hi\n");
    await commitAll(repo, "base");
    const handlers = new Map<string, (a: string, c: never) => Promise<void>>();
    registerWorkspaceCommands(
      {
        registerCommand: (name: string, def: { handler: (a: string, c: never) => Promise<void> }) =>
          handlers.set(name, def.handler),
      } as never,
      { state: () => null },
    );
    const handler = handlers.get("odd-tracked") as (a: string, c: never) => Promise<void>;
    const notes: Array<{ kind?: string | undefined; message: string }> = [];
    await handler("", {
      cwd: repo,
      ui: { notify: (m: string, k?: string) => notes.push({ kind: k, message: m }) },
    } as never);
    expect(notes.length).toBeGreaterThanOrEqual(1);
    expect(notes[0]?.message).toContain("versioning:");
    expect((await git(repo, ["status", "--porcelain"])).trim()).toBe("");
  });

  it("outside a git repo it notifies an error without opening the panel", async () => {
    const plain = join(repo, "..", "plain-outside");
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
  });
});
