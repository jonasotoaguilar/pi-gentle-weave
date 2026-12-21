import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { registerSkillsCommand, setSkillsTuiLoader } from "../../lib/skills/skills-command.ts";
import { createSkillsPanel } from "../../lib/skills/skills-panel.ts";
import { helpers, stripAnsi, theme } from "../files/helpers.ts";
import { createFakeContext, createFakePi, type FakePi } from "./fake.ts";

// The `/skills` panel: an interactive card over both registries.
// Global entries live in the file PI_WORKSPACES_SKILLS_FILE points at; project
// entries live in `<cwd>/.pi/skills/skills.json`. The fake custom host
// captures the factory and drives the component with raw keys, like the
// `/files` tests do.

interface SkillsComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  dispose?: () => void;
}

interface Mount {
  component: SkillsComponent;
  options: unknown;
  customArgCount: number;
  doneCalls: number;
}

type RegistryDoc = Record<string, Record<string, unknown>>;

let scratch = "";
let cwd = "";
let globalFile = "";
let projectFile = "";
let alphaPath = "";
let betaPath = "";
let midPath = "";
let gonePath = "";
let previousSkillsFile: string | undefined;
let installed: InstalledExtension | null = null;
let installCount = 0;

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function textOf(component: SkillsComponent, width = 120): string {
  return component
    .render(width)
    .map((line) => stripAnsi(line))
    .join("\n");
}

function writeRegistry(file: string, doc: RegistryDoc): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
}

function readRegistry(file: string): RegistryDoc {
  return JSON.parse(readFileSync(file, "utf8")) as RegistryDoc;
}

/** Seed both scopes; file order is deliberately not name order, so a sorted list proves sorting. */
function seed() {
  writeRegistry(globalFile, {
    [gonePath]: {
      name: "gone-skill",
      enabled: true,
      available: false,
      path: gonePath,
      hooks: { enabled: true, prompt: [], pretool: {}, posttool: {} },
    },
    [midPath]: {
      name: "mid-skill",
      enabled: false,
      available: true,
      path: midPath,
      hooks: { enabled: false, prompt: ["mid prompt rule"], pretool: {}, posttool: {} },
      customNote: "keep-me",
    },
    [alphaPath]: {
      name: "alpha-skill",
      enabled: true,
      available: true,
      path: alphaPath,
      hooks: {
        enabled: true,
        prompt: ["alpha prompt rule"],
        pretool: { bash: ["alpha pre bash"], read: ["alpha pre read"] },
        posttool: { read: ["alpha post read"], edit: ["alpha post edit"] },
        customHookNote: "keep-me-too",
      },
      customNote: "keep-me",
    },
  });
  writeRegistry(projectFile, {
    [betaPath]: {
      name: "beta-skill",
      enabled: true,
      available: true,
      path: betaPath,
      hooks: { enabled: true, prompt: [], pretool: {}, posttool: { edit: ["beta post edit"] } },
    },
  });
}

function installExtension(): FakePi {
  const pi = createFakePi();
  installCount += 1;
  installed = install(pi, {
    stateDir: join(scratch, `state-${installCount}`),
    mergeCycle: async () => null,
  });
  return pi;
}

let forceRenderCalls: boolean[] = [];
const fakeTui = {
  terminal: { rows: 40 },
  requestRender: (force?: boolean) => {
    forceRenderCalls.push(force === true);
  },
};

interface PanelContext {
  cwd: string;
  notifications: Array<{ kind: string | undefined; message: string }>;
  ui: {
    notify: (message: string, kind?: string) => void;
    custom?: (factory: unknown, options: unknown) => Promise<unknown>;
  };
}

function panelContext(mounts: Mount[]): PanelContext {
  const notifications: PanelContext["notifications"] = [];
  const custom = (factory: unknown, ...rest: unknown[]) =>
    new Promise((resolve) => {
      const mount: Mount = {
        component: undefined as unknown as SkillsComponent,
        options: rest[0],
        customArgCount: rest.length,
        doneCalls: 0,
      };
      const run = factory as (
        tui: unknown,
        themeValue: unknown,
        keybindings: unknown,
        done: (value: unknown) => void,
      ) => SkillsComponent;
      mount.component = run(fakeTui, theme, {}, (value: unknown) => {
        mount.doneCalls += 1;
        resolve(value);
      });
      mounts.push(mount);
    });
  return {
    cwd,
    notifications,
    ui: {
      notify: (message: string, kind?: string) => {
        notifications.push({ kind, message });
      },
      custom: custom as NonNullable<PanelContext["ui"]["custom"]>,
    },
  };
}

async function openPanel(pi: FakePi, mounts: Mount[]) {
  const handler = pi.commands.get("skills")?.handler;
  if (handler === undefined) throw new Error("the skills command is not registered");
  const ctx = panelContext(mounts);
  const running = handler("", ctx as never);
  await waitFor(() => mounts.length >= 1, "the skills mount");
  const mount = mounts[0];
  if (mount === undefined) throw new Error("the skills mount is missing");
  return { running, mount, ctx };
}

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "pi-ws-skills-command-"));
  cwd = join(scratch, "project");
  mkdirSync(cwd, { recursive: true });
  globalFile = join(scratch, "global-registry", "skills.json");
  projectFile = join(cwd, ".pi", "skills", "skills.json");
  alphaPath = join(scratch, "global-skills", "alpha", "SKILL.md");
  betaPath = join(cwd, ".agents", "skills", "beta", "SKILL.md");
  midPath = join(scratch, "global-skills", "mid", "SKILL.md");
  gonePath = join(scratch, "global-skills", "gone", "SKILL.md");
  previousSkillsFile = process.env.PI_WORKSPACES_SKILLS_FILE;
  process.env.PI_WORKSPACES_SKILLS_FILE = globalFile;
});

afterAll(() => {
  setSkillsTuiLoader(async () => ({}));
  if (previousSkillsFile === undefined) delete process.env.PI_WORKSPACES_SKILLS_FILE;
  else process.env.PI_WORKSPACES_SKILLS_FILE = previousSkillsFile;
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  forceRenderCalls = [];
  setSkillsTuiLoader(async () => helpers);
  seed();
});

afterEach(async () => {
  if (installed !== null) {
    await installed.close();
    installed = null;
  }
});

describe("/skills registration (S9)", () => {
  it("registers the skills command on the installed extension", () => {
    const pi = installExtension();
    expect(pi.commands.has("skills")).toBe(true);
    expect(typeof pi.commands.get("skills")?.handler).toBe("function");
  });

  it("tells the user it needs an interactive overlay instead of throwing (S9)", async () => {
    const pi = installExtension();
    const handler = pi.commands.get("skills")?.handler;
    if (handler === undefined) throw new Error("the skills command is not registered");
    const notifications: Array<{ kind: string | undefined; message: string }> = [];
    const ctx = {
      cwd,
      ui: {
        notify: (message: string, kind?: string) => {
          notifications.push({ kind, message });
        },
      },
    };
    await handler("", ctx as never);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.kind).toBe("info");
    expect(notifications[0]?.message).toContain("interactive session");
    expect(notifications[0]?.message).not.toContain("overlay");
  });
});

describe("/skills list (S9, S8)", () => {
  it("lists available skills from both scopes, identified and sorted, excluding unavailable ones", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    const text = textOf(mount.component);
    expect(text).toContain("Skills");
    expect(text).not.toContain("gone-skill");
    // Totals ride above the list, and scope is a separate bracketed badge per row.
    expect(text).toContain("total: 3 skills");
    expect(text).toContain("enabled: 2");
    expect(text).toContain("disabled: 1");
    expect(text).toContain("hooks off: 1");
    expect(text).toContain("[global] 2");
    expect(text).toContain("[project] 1");
    const alphaLine0 = text.split("\n").find((line) => line.includes("alpha-skill")) ?? "";
    const betaLine0 = text.split("\n").find((line) => line.includes("beta-skill")) ?? "";
    expect(alphaLine0).toContain("[global]");
    expect(betaLine0).toContain("[project]");
    // Deterministic order by name: alpha (global), beta (project), mid (global).
    const alphaAt = text.indexOf("alpha-skill");
    const betaAt = text.indexOf("beta-skill");
    const midAt = text.indexOf("mid-skill");
    expect(alphaAt).toBeGreaterThanOrEqual(0);
    expect(betaAt).toBeGreaterThan(alphaAt);
    expect(midAt).toBeGreaterThan(betaAt);
    // Disabled state is visible so the skill can be re-enabled.
    const midLine = text.split("\n").find((line) => line.includes("mid-skill")) ?? "";
    expect(midLine).toContain("disabled");
    expect(midLine).toContain("hooks off");
    // S1: mounted in the input (editor) slot — `ctx.ui.custom(factory)` with NO options object,
    // not a centered overlay.
    expect(mount.customArgCount).toBe(0);
    expect(mount.options).toBeUndefined();
    // S2: the picker-view frame — rounded top rule with title left and `esc` right, side
    // borders on body rows, rounded bottom rule, lowercase legends, no special-key glyphs.
    const lines = text.split("\n");
    expect(lines[0]).toContain("╭─ Skills");
    expect(lines[0]).toContain("esc");
    expect(lines[0]?.endsWith("─╮")).toBe(true);
    expect(lines[lines.length - 1]).toContain("╰");
    expect(lines[lines.length - 1]?.endsWith("╯")).toBe(true);
    expect(lines.some((line) => line.startsWith("│"))).toBe(true);
    expect(text).toContain("↑↓ navigate");
    expect(text).not.toContain("↑↓ move");
    expect(text).not.toContain("move");
    expect(text).toContain("enter open");
    expect(text).toContain("esc close");
    expect(text).not.toContain("↵");
    expect(text).not.toContain("⇆");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("moves the selection clamped with arrows and j/k, and esc closes exactly once (S9)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    const selectedLine = () =>
      textOf(mount.component)
        .split("\n")
        .find((line) => line.includes("▸")) ?? "";
    expect(selectedLine()).toContain("alpha-skill");
    mount.component.handleInput("\u001b[B"); // down
    expect(selectedLine()).toContain("beta-skill");
    mount.component.handleInput("j");
    expect(selectedLine()).toContain("mid-skill");
    mount.component.handleInput("j"); // clamped at the last row
    expect(selectedLine()).toContain("mid-skill");
    mount.component.handleInput("k");
    expect(selectedLine()).toContain("beta-skill");
    mount.component.handleInput("\u001b[A"); // up
    mount.component.handleInput("\u001b[A"); // clamped at the first row
    expect(selectedLine()).toContain("alpha-skill");
    mount.component.handleInput("\u001b");
    await running;
    expect(mount.doneCalls).toBe(1);
    // S1: closing forces one full repaint (`requestRender(true)`) after `done`.
    expect(forceRenderCalls).toContain(true);
    // Input after close never settles the overlay a second time.
    mount.component.handleInput("\u001b");
    expect(mount.doneCalls).toBe(1);
  });
});

describe("/skills detail and toggles (S9, S10, S6)", () => {
  it("shows path, status and hooks totals only in detail, then all rules in the hooks view (S3)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\r");
    const text = textOf(mount.component);
    expect(text).toContain("Skills · alpha-skill");
    expect(text).toContain("scope: [global]");
    expect(text).toContain(alphaPath.replace(/^\/home\/[^/]+\//, "~/"));
    expect(text).toContain("status: enabled · hooks on");
    expect(text).toContain("global: on · project: default · override: none");
    expect(text).toContain("available: yes (automatic)");
    // Hooks subsection: totals for all three phases, aligned, and no rule text inline.
    expect(text).toContain("hooks");
    expect(text).toMatch(/prompt\s+1/);
    expect(text).toMatch(/pretool\s+2/);
    expect(text).toMatch(/posttool\s+2/);
    expect(text).not.toContain("alpha prompt rule");
    expect(text).not.toContain("alpha pre bash");
    expect(text).not.toContain("alpha pre read");
    expect(text).not.toContain("alpha post read");
    expect(text).not.toContain("alpha post edit");
    expect(text).toContain("enter hooks");
    expect(text).toContain("g toggle global");
    expect(text).toContain("p toggle project");
    expect(text).toContain("h toggle hooks");
    expect(text).toContain("o toggle project hooks");
    expect(text).not.toContain("space toggle skill");
    expect(text).toContain("esc back");
    expect(mount.component.render(120)).toHaveLength(13);
    // Enter opens the separate hooks view listing every configured rule.
    mount.component.handleInput("\r");
    const hooksText = textOf(mount.component);
    expect(hooksText).toContain("Skills · alpha-skill · hooks");
    expect(hooksText).toContain("alpha prompt rule");
    expect(hooksText).toContain("alpha pre bash");
    expect(hooksText).toContain("alpha pre read");
    expect(hooksText).toContain("alpha post read");
    expect(hooksText).toContain("alpha post edit");
    expect(hooksText).toContain("esc back");
    expect(hooksText).not.toContain("↑↓ scroll");
    expect(mount.component.render(120).length).toBeLessThanOrEqual(16);
    mount.component.handleInput("\u001b"); // hooks -> detail
    const backDetail = textOf(mount.component);
    expect(backDetail).toContain("Skills · alpha-skill");
    expect(backDetail).not.toContain("alpha prompt rule");
    expect(backDetail).toContain("enter hooks");
    mount.component.handleInput("\u001b"); // detail -> list
    expect(textOf(mount.component)).toContain("beta-skill");
    mount.component.handleInput("\u001b"); // close
    await running;
  });

  it("scrolls the hooks view to every rule, ignores toggles there, and ctrl+c closes (S3)", async () => {
    const manyPath = join(scratch, "many-hooks", "SKILL.md");
    const promptRules = Array.from(
      { length: 20 },
      (_, at) => `rule-${String(at).padStart(2, "0")}`,
    );
    writeRegistry(projectFile, {
      [manyPath]: {
        name: "many-hooks",
        enabled: true,
        available: true,
        path: manyPath,
        hooks: {
          enabled: true,
          prompt: promptRules,
          pretool: { bash: ["pre-bash-one", "pre-bash-two"] },
          posttool: {},
        },
      },
    });
    writeRegistry(globalFile, {});
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\r"); // detail
    const detailText = textOf(mount.component);
    expect(detailText).toMatch(/prompt\s+20/);
    expect(detailText).toMatch(/pretool\s+2/);
    expect(detailText).toMatch(/posttool\s+0/);
    expect(detailText).not.toContain("rule-00");
    mount.component.handleInput("\r"); // hooks view
    const frames: string[] = [textOf(mount.component)];
    const lengths: number[] = [mount.component.render(120).length];
    expect(frames[0]).toContain("↓");
    expect(frames[0]).toContain("↑↓ scroll");
    // Toggles do nothing in the hooks view.
    const before = readRegistry(projectFile);
    mount.component.handleInput("g");
    mount.component.handleInput("p");
    mount.component.handleInput("h");
    mount.component.handleInput("o");
    expect(readRegistry(projectFile)).toEqual(before);
    for (let step = 0; step < 40; step += 1) {
      mount.component.handleInput("j");
      frames.push(textOf(mount.component));
      lengths.push(mount.component.render(120).length);
    }
    const seen = frames.join("\n");
    for (const rule of promptRules) expect(seen).toContain(rule);
    expect(seen).toContain("pre-bash-one");
    expect(seen).toContain("pre-bash-two");
    expect(seen).toMatch(/↑ \d+ more/);
    expect(Math.max(...lengths)).toBe(16);
    // ctrl+j / ctrl+k scroll too.
    mount.component.handleInput("\u000b"); // ctrl+k up
    mount.component.handleInput("\n"); // ctrl+j down
    mount.component.handleInput("\u0003"); // ctrl+c closes from hooks
    await running;
    expect(mount.doneCalls).toBe(1);
  });

  it("shows no hooks configured in the hooks view when the skill has none (S3)", async () => {
    const plainPath = join(scratch, "plain", "SKILL.md");
    writeRegistry(projectFile, {
      [plainPath]: {
        name: "plain-skill",
        enabled: true,
        available: true,
        path: plainPath,
        hooks: { enabled: true, prompt: [], pretool: {}, posttool: {} },
      },
    });
    writeRegistry(globalFile, {});
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\r");
    const detailText = textOf(mount.component);
    expect(detailText).toMatch(/prompt\s+0/);
    expect(detailText).toMatch(/pretool\s+0/);
    expect(detailText).toMatch(/posttool\s+0/);
    mount.component.handleInput("\r");
    const hooksText = textOf(mount.component);
    expect(hooksText).toContain("Skills · plain-skill · hooks");
    expect(hooksText).toContain("no hooks configured");
    expect(hooksText).not.toContain("↑↓ scroll");
    mount.component.handleInput("\u001b");
    expect(textOf(mount.component)).toContain("plain-skill");
    mount.component.handleInput("\u001b");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("toggling enabled on a global skill writes only the global registry, preserving the rest", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    const globalBefore = readRegistry(globalFile);
    const projectBefore = readRegistry(projectFile);
    mount.component.handleInput("\r"); // alpha-skill (global)
    mount.component.handleInput("g"); // g toggles the global entry
    const text = textOf(mount.component);
    expect(text).toContain("status: disabled");
    expect(text).toContain("global: off · project: default");
    const globalAfter = readRegistry(globalFile);
    const alpha = globalAfter[alphaPath];
    expect(alpha?.enabled).toBe(false);
    expect(alpha?.available).toBe(true);
    expect(alpha?.customNote).toBe("keep-me");
    expect(alpha?.hooks).toEqual(globalBefore[alphaPath]?.hooks);
    expect(readRegistry(projectFile)).toEqual(projectBefore);
    mount.component.handleInput("\u001b");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("toggling enabled on a project skill writes the project registry (S8)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\u001b[B"); // beta-skill (project)
    mount.component.handleInput("\r");
    mount.component.handleInput("p"); // p toggles the project entry
    expect(textOf(mount.component)).toContain("status: disabled");
    expect(textOf(mount.component)).toContain("global: default · project: off");
    const project = readRegistry(projectFile);
    expect(project[betaPath]?.enabled).toBe(false);
    expect(project[betaPath]?.available).toBe(true);
    expect(readRegistry(globalFile)[alphaPath]?.enabled).toBe(true);
    mount.component.handleInput("\u001b");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("p on a global skill writes only a minimal project override and wins over global (S5)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    const globalBefore = readFileSync(globalFile, "utf8");
    mount.component.handleInput("\r"); // alpha-skill (global)
    mount.component.handleInput("p");
    const text = textOf(mount.component);
    expect(text).toContain("status: disabled");
    expect(text).toContain("global: on · project: off · override: project");
    const project = readRegistry(projectFile);
    expect(project[alphaPath]).toEqual({ name: "alpha-skill", path: alphaPath, enabled: false });
    expect(readFileSync(globalFile, "utf8")).toBe(globalBefore);
    expect(readRegistry(globalFile)[alphaPath]?.available).toBe(true);
    // Toggling project back writes enabled:true in the override; global stays untouched.
    mount.component.handleInput("p");
    expect(textOf(mount.component)).toContain("status: enabled");
    expect(textOf(mount.component)).toContain("global: on · project: on · override: project");
    expect(readRegistry(projectFile)[alphaPath]).toEqual({
      name: "alpha-skill",
      path: alphaPath,
      enabled: true,
    });
    expect(readFileSync(globalFile, "utf8")).toBe(globalBefore);
    // Back in the list the skill appears exactly once, with the project marker while overridden.
    mount.component.handleInput("p"); // off again via project
    mount.component.handleInput("\u001b");
    const listText = textOf(mount.component);
    expect(listText.match(/alpha-skill/g)).toHaveLength(1);
    const alphaLine = listText.split("\n").find((line) => line.includes("alpha-skill")) ?? "";
    expect(alphaLine).toContain("disabled");
    expect(alphaLine).toContain("override");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("p enables a globally disabled skill only for this project (S5)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\u001b[B");
    mount.component.handleInput("j"); // mid-skill (global, enabled: false)
    mount.component.handleInput("\r");
    expect(textOf(mount.component)).toContain("status: disabled");
    expect(textOf(mount.component)).toContain("global: off · project: default");
    mount.component.handleInput("p");
    expect(textOf(mount.component)).toContain("status: enabled");
    expect(textOf(mount.component)).toContain("global: off · project: on · override: project");
    expect(readRegistry(projectFile)[midPath]?.enabled).toBe(true);
    expect(readRegistry(globalFile)[midPath]?.enabled).toBe(false);
    expect(readRegistry(globalFile)[midPath]?.available).toBe(true);
    mount.component.handleInput("\u001b");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("g on a project-only skill refuses without writing either file (S5)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    const globalBefore = readFileSync(globalFile, "utf8");
    const projectBefore = readFileSync(projectFile, "utf8");
    mount.component.handleInput("\u001b[B"); // beta-skill (project)
    mount.component.handleInput("\r");
    mount.component.handleInput("g");
    expect(textOf(mount.component)).toContain("unchanged");
    expect(readFileSync(globalFile, "utf8")).toBe(globalBefore);
    expect(readFileSync(projectFile, "utf8")).toBe(projectBefore);
    mount.component.handleInput("\u001b");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("g toggles the global entry back on (S5)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\r"); // alpha-skill (global)
    mount.component.handleInput("g");
    expect(readRegistry(globalFile)[alphaPath]?.enabled).toBe(false);
    mount.component.handleInput("g");
    expect(textOf(mount.component)).toContain("status: enabled");
    expect(textOf(mount.component)).toContain("global: on · project: default");
    expect(readRegistry(globalFile)[alphaPath]?.enabled).toBe(true);
    expect(readRegistry(globalFile)[alphaPath]?.available).toBe(true);
    expect(readRegistry(projectFile)[alphaPath]).toBeUndefined();
    mount.component.handleInput("\u001b");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("toggling hooks with h writes only hooks.enabled, keeping enabled unchanged (S6)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\r"); // alpha-skill
    mount.component.handleInput("h");
    const text = textOf(mount.component);
    expect(text).toContain("status: enabled · hooks off");
    const alpha = readRegistry(globalFile)[alphaPath];
    const hooks = alpha?.hooks as Record<string, unknown> | undefined;
    expect(hooks?.enabled).toBe(false);
    expect(hooks?.customHookNote).toBe("keep-me-too");
    expect(alpha?.enabled).toBe(true);
    expect(alpha?.available).toBe(true);
    mount.component.handleInput("\u001b");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("o on a global skill writes a minimal project hooks override and wins over global hooks", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    const globalBefore = readFileSync(globalFile, "utf8");
    mount.component.handleInput("\r"); // alpha-skill (global, hooks on)
    mount.component.handleInput("o");
    const text = textOf(mount.component);
    expect(text).toContain("project hooks: off");
    expect(text).toContain("status: enabled · hooks off");
    expect(text).toContain("hooks global: on");
    expect(text).toContain("hooks project: off");
    expect(text).toContain("hooks override: project");
    // The skill itself stays enabled/available; only this project's hooks are off.
    expect(readRegistry(projectFile)[alphaPath]).toEqual({
      name: "alpha-skill",
      path: alphaPath,
      hooks: { enabled: false },
    });
    expect(readFileSync(globalFile, "utf8")).toBe(globalBefore);
    expect(readRegistry(globalFile)[alphaPath]?.available).toBe(true);
    // Toggling back on flips the project hooks value; global hooks stay untouched.
    mount.component.handleInput("o");
    const onText = textOf(mount.component);
    expect(onText).toContain("project hooks: on");
    expect(onText).toContain("status: enabled · hooks on");
    expect(onText).toContain("hooks project: on");
    expect(readRegistry(projectFile)[alphaPath]).toEqual({
      name: "alpha-skill",
      path: alphaPath,
      hooks: { enabled: true },
    });
    expect(readFileSync(globalFile, "utf8")).toBe(globalBefore);
    // Off again, back in the list the skill appears once with the effective hooks-off marker.
    mount.component.handleInput("o");
    mount.component.handleInput("\u001b");
    const listText = textOf(mount.component);
    expect(listText.match(/alpha-skill/g)).toHaveLength(1);
    const alphaLine = listText.split("\n").find((line) => line.includes("alpha-skill")) ?? "";
    expect(alphaLine).toContain("hooks off");
    expect(alphaLine).not.toContain("disabled");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("o with no project registry shows the error and changes nothing", async () => {
    const panel = createSkillsPanel({
      entries: [
        {
          entry: {
            name: "alpha-skill",
            path: alphaPath,
            enabled: true,
            available: true,
            hooks: { enabled: true, prompt: ["alpha prompt rule"], pretool: {}, posttool: {} },
          },
          scope: "global",
          file: globalFile,
        },
      ] as never,
      theme,
      helpers,
      rowsAvailable: 16,
    });
    const globalBefore = readFileSync(globalFile, "utf8");
    const projectBefore = readFileSync(projectFile, "utf8");
    panel.handleInput("\r");
    panel.handleInput("o");
    const text = panel
      .render(120)
      .map((line) => stripAnsi(line))
      .join("\n");
    expect(text).toContain("no project registry; project hooks unchanged");
    expect(text).toContain("status: enabled · hooks on");
    expect(readFileSync(globalFile, "utf8")).toBe(globalBefore);
    expect(readFileSync(projectFile, "utf8")).toBe(projectBefore);
    panel.dispose();
  });

  it("esc in detail returns to a reloaded list; ctrl+c in detail closes (S9)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\r");
    mount.component.handleInput("g"); // disable alpha globally
    mount.component.handleInput("\u001b"); // back, reloaded from disk
    const listText = textOf(mount.component);
    const alphaLine = listText.split("\n").find((line) => line.includes("alpha-skill")) ?? "";
    expect(alphaLine).toContain("disabled");
    mount.component.handleInput("\r");
    mount.component.handleInput("\u0003"); // ctrl+c closes from detail
    await running;
    expect(mount.doneCalls).toBe(1);
  });

  it("never mutates available from any key (S5 via S9)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    // List keys that look toggle-ish do nothing there.
    const before = readRegistry(globalFile);
    mount.component.handleInput(" ");
    mount.component.handleInput("e");
    mount.component.handleInput("h");
    mount.component.handleInput("o");
    expect(readRegistry(globalFile)).toEqual(before);
    expect(readRegistry(projectFile)[alphaPath]).toBeUndefined();
    mount.component.handleInput("\r"); // alpha detail
    for (const key of ["a", "v", "u", " ", "e", "h", "t", "g", "p"]) {
      mount.component.handleInput(key);
    }
    const globalAfter = readRegistry(globalFile);
    expect(globalAfter[alphaPath]?.available).toBe(true);
    expect(globalAfter[midPath]?.available).toBe(true);
    expect(globalAfter[gonePath]?.available).toBe(false);
    expect(readRegistry(projectFile)[betaPath]?.available).toBe(true);
    mount.component.handleInput("\u001b");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("shows the empty state when no skill is available (S9)", async () => {
    writeRegistry(globalFile, {
      [gonePath]: {
        name: "gone-skill",
        enabled: true,
        available: false,
        path: gonePath,
        hooks: { enabled: true, prompt: [], pretool: {}, posttool: {} },
      },
    });
    writeRegistry(projectFile, {});
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    expect(textOf(mount.component)).toContain("No available skills");
    mount.component.handleInput("\r"); // enter on an empty list is a no-op, not a crash
    expect(textOf(mount.component)).toContain("No available skills");
    mount.component.handleInput("\u001b");
    await running;
    expect(mount.doneCalls).toBe(1);
  });
});

describe("/skills scroll hints and refresh (S2, S4)", () => {
  it("shows 5 skills at once in a 13-row list panel with a blank row before the legend (S2)", async () => {
    const doc: RegistryDoc = {};
    for (let at = 0; at < 30; at += 1) {
      const skillPath = join(scratch, "many", `skill-${at}`, "SKILL.md");
      doc[skillPath] = {
        name: `skill-${String(at).padStart(2, "0")}`,
        enabled: true,
        available: true,
        path: skillPath,
        hooks: { enabled: true, prompt: [], pretool: {}, posttool: {} },
      };
    }
    writeRegistry(projectFile, doc);
    writeRegistry(globalFile, {});
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    const lines = mount.component.render(120);
    expect(lines).toHaveLength(13);
    expect(stripAnsi(lines.at(-3) ?? "")).toMatch(/^│\s+│$/);
    const text = textOf(mount.component);
    for (const name of ["skill-00", "skill-01", "skill-02", "skill-03", "skill-04"]) {
      expect(text).toContain(name);
    }
    expect(text).not.toContain("skill-05");
    expect(text).toMatch(/↓ 25 more/);
    mount.component.handleInput("\u001b");
    await running;
  });

  it("shows up/down more hints when the list overflows the row budget (S2)", async () => {
    const doc: RegistryDoc = {};
    for (let at = 0; at < 30; at += 1) {
      const skillPath = join(scratch, "many", `skill-${at}`, "SKILL.md");
      doc[skillPath] = {
        name: `skill-${String(at).padStart(2, "0")}`,
        enabled: true,
        available: true,
        path: skillPath,
        hooks: { enabled: true, prompt: [], pretool: {}, posttool: {} },
      };
    }
    writeRegistry(projectFile, doc);
    writeRegistry(globalFile, {});
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    let text = textOf(mount.component);
    expect(text).toMatch(/↓ \d+ more/);
    for (let at = 0; at < 29; at += 1) mount.component.handleInput("j");
    text = textOf(mount.component);
    expect(text).toMatch(/↑ \d+ more/);
    expect(text).toContain("skill-29");
    mount.component.handleInput("\u001b");
    await running;
  });

  it("refreshes the registries from the last host-loaded skills before opening (S4)", async () => {
    const previousHome = process.env.HOME;
    const previousChild = process.env.GENTLE_PI_AGENTS_CHILD;
    process.env.HOME = join(scratch, "home");
    mkdirSync(process.env.HOME, { recursive: true });
    delete process.env.GENTLE_PI_AGENTS_CHILD;
    try {
      const refreshedDir = join(scratch, "global-skills", "refreshed");
      mkdirSync(refreshedDir, { recursive: true });
      const refreshedPath = join(refreshedDir, "SKILL.md");
      writeFileSync(refreshedPath, "# refreshed-skill\n");
      const pi = installExtension();
      const ctx = createFakeContext({ cwd, recordedCwd: cwd });
      await pi.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
      await pi.fire(
        "before_agent_start",
        {
          type: "before_agent_start",
          messageType: "user",
          systemPrompt: "",
          prompt: "hello",
          systemPromptOptions: {
            skills: [{ name: "refreshed-skill", filePath: refreshedPath, baseDir: refreshedDir }],
          },
        },
        ctx,
      );
      // A stale registry written after the host list was observed: opening `/skills`
      // must refresh from the observed list before it loads, or this skill stays hidden.
      writeRegistry(globalFile, {
        [refreshedPath]: {
          name: "refreshed-skill",
          enabled: true,
          available: false,
          path: refreshedPath,
          hooks: { enabled: true, prompt: [], pretool: {}, posttool: {} },
        },
      });
      const mounts: Mount[] = [];
      const { running, mount } = await openPanel(pi, mounts);
      expect(textOf(mount.component)).toContain("refreshed-skill");
      expect(readRegistry(globalFile)[refreshedPath]?.available).toBe(true);
      mount.component.handleInput("\u001b");
      await running;
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousChild === undefined) delete process.env.GENTLE_PI_AGENTS_CHILD;
      else process.env.GENTLE_PI_AGENTS_CHILD = previousChild;
    }
  });

  it("still opens the panel when the refresh callback fails (S4)", async () => {
    let handler: ((args: string, ctx: never) => Promise<void>) | undefined;
    registerSkillsCommand(
      {
        registerCommand: (_name, command) => {
          handler = command.handler as (args: string, ctx: never) => Promise<void>;
        },
      },
      {
        refresh: () => {
          throw new Error("registry exploded");
        },
      },
    );
    if (handler === undefined) throw new Error("the skills command is not registered");
    const mounts: Mount[] = [];
    const running = handler("", panelContext(mounts) as never);
    await waitFor(() => mounts.length >= 1, "the skills mount");
    const mount = mounts[0];
    if (mount === undefined) throw new Error("the skills mount is missing");
    expect(textOf(mount.component)).toContain("alpha-skill");
    mount.component.handleInput("\u001b");
    await running;
  });
});

describe("/skills legend separation", () => {
  it("puts a blank row between the body and the legend in list, detail and hooks views", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    const blankBeforeLegend = () => {
      const rows = mount.component.render(120).map((line) => stripAnsi(line));
      // The legend rides the row right above the bottom rule.
      expect(rows.at(-2)).toMatch(/↑↓|enter|esc/);
      expect(rows.at(-3)).toMatch(/^│\s+│$/);
    };
    blankBeforeLegend(); // list
    mount.component.handleInput("\r"); // detail
    blankBeforeLegend();
    mount.component.handleInput("\r"); // hooks
    blankBeforeLegend();
    mount.component.handleInput("\u001b"); // hooks -> detail
    mount.component.handleInput("\u001b"); // detail -> list
    mount.component.handleInput("\u001b"); // close
    await running;
  });
});

describe("/skills theme painting (S1)", () => {
  // The real host theme is a class instance whose fg/bg/bold use `this`.
  class ClassTheme {
    tag = "T";
    fg(role: string, value: string): string {
      return `[fg:${role}:${this.tag}:${value}]`;
    }
    bg(role: string, value: string): string {
      return `[bg:${role}:${this.tag}:${value}]`;
    }
    bold(value: string): string {
      return `[bold:${this.tag}:${value}]`;
    }
  }

  class HostileTheme {
    fg(): string {
      throw new Error("boom");
    }
    bg(): string {
      throw new Error("boom");
    }
    bold(): string {
      throw new Error("boom");
    }
  }

  function panelWith(themeValue: unknown) {
    const entries = [
      {
        entry: {
          name: "alpha-skill",
          path: alphaPath,
          enabled: true,
          available: true,
          hooks: { enabled: true, prompt: [], pretool: {}, posttool: {} },
        },
        scope: "global",
        file: globalFile,
      },
    ] as never;
    return createSkillsPanel({ entries, theme: themeValue, helpers, rowsAvailable: 16 });
  }

  it("paints border, title, keys and the selected band through a class theme (S1)", () => {
    const panel = panelWith(new ClassTheme());
    const raw = panel.render(120).join("\n");
    expect(raw).toContain("[fg:border:T:");
    expect(raw).toContain("[fg:customMessageLabel:T:Skills]");
    expect(raw).toContain("[fg:accent:T:esc]");
    expect(raw).toContain("[fg:dim:T:");
    expect(raw).toContain("[fg:muted:T:");
    expect(raw).toContain("[fg:text:T:alpha-skill]");
    const focusedLine = panel.render(120).find((line) => line.includes("alpha-skill")) ?? "";
    expect(focusedLine).toContain("[bg:selectedBg:T:");
  });

  it("falls back to plain text for a hostile theme (S1)", () => {
    const panel = panelWith(new HostileTheme());
    const text = panel.render(120).join("\n");
    expect(text).toContain("Skills");
    expect(text).toContain("alpha-skill");
  });
});
