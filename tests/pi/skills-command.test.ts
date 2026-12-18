import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type InstalledExtension, install } from "../../extensions/pi-workspaces.ts";
import { setSkillsTuiLoader } from "../../lib/skills/skills-command.ts";
import { helpers, stripAnsi, theme } from "../files/helpers.ts";
import { createFakePi, type FakePi } from "./fake.ts";

// The `/skills` panel (T3, S9/S10): an interactive card over both registries.
// Global entries live in the file PI_WORKSPACES_SKILLS_FILE points at; project
// entries live in `<cwd>/.pi/skills/skills.json` (S8). The fake custom host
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

const fakeTui = {
  terminal: { rows: 40 },
  requestRender: () => {},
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
  const custom = (factory: unknown, options: unknown) =>
    new Promise((resolve) => {
      const mount: Mount = {
        component: undefined as unknown as SkillsComponent,
        options,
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
    expect(notifications[0]?.message).toContain("interactive session with overlay support");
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
    // Scope is identified per row (S8/S9).
    expect(text).toContain("[global]");
    expect(text).toContain("[project]");
    // Deterministic order by name: alpha (global), beta (project), mid (global).
    const alphaAt = text.indexOf("alpha-skill");
    const betaAt = text.indexOf("beta-skill");
    const midAt = text.indexOf("mid-skill");
    expect(alphaAt).toBeGreaterThanOrEqual(0);
    expect(betaAt).toBeGreaterThan(alphaAt);
    expect(midAt).toBeGreaterThan(betaAt);
    // Disabled state is visible so the skill can be re-enabled (S9).
    const midLine = text.split("\n").find((line) => line.includes("mid-skill")) ?? "";
    expect(midLine).toContain("disabled");
    expect(midLine).toContain("hooks off");
    // The overlay options mirror the /files card.
    expect(mount.options).toEqual({
      overlay: true,
      overlayOptions: { anchor: "center", width: "70%", minWidth: 60, maxHeight: "85%" },
    });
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
    // Input after close never settles the overlay a second time.
    mount.component.handleInput("\u001b");
    expect(mount.doneCalls).toBe(1);
  });
});

describe("/skills detail and toggles (S9, S10, S6)", () => {
  it("shows path, enabled/hooks status and the configured hooks read-only (S10)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\r");
    const text = textOf(mount.component);
    expect(text).toContain("alpha-skill");
    expect(text).toContain("[global]");
    expect(text).toContain(alphaPath);
    expect(text).toContain("enabled: on");
    expect(text).toContain("hooks.enabled: on");
    expect(text).toContain("alpha prompt rule");
    expect(text).toContain("alpha pre bash");
    expect(text).toContain("alpha pre read");
    expect(text).toContain("alpha post read");
    expect(text).toContain("alpha post edit");
    // A tool list with no configured rules says so instead of vanishing.
    expect(text).toContain("(none)");
    mount.component.handleInput("\u001b"); // back to the list
    expect(textOf(mount.component)).toContain("beta-skill");
    mount.component.handleInput("\u001b"); // close
    await running;
  });

  it("toggling enabled on a global skill writes only the global registry, preserving the rest", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    const globalBefore = readRegistry(globalFile);
    const projectBefore = readRegistry(projectFile);
    mount.component.handleInput("\r"); // alpha-skill (global)
    mount.component.handleInput(" "); // space toggles the whole skill
    const text = textOf(mount.component);
    expect(text).toContain("enabled: off");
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
    mount.component.handleInput("e"); // e also toggles the whole skill
    expect(textOf(mount.component)).toContain("enabled: off");
    const project = readRegistry(projectFile);
    expect(project[betaPath]?.enabled).toBe(false);
    expect(project[betaPath]?.available).toBe(true);
    expect(readRegistry(globalFile)[alphaPath]?.enabled).toBe(true);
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
    expect(text).toContain("hooks.enabled: off");
    expect(text).toContain("enabled: on");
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

  it("esc in detail returns to a reloaded list; ctrl+c in detail closes (S9)", async () => {
    const pi = installExtension();
    const mounts: Mount[] = [];
    const { running, mount } = await openPanel(pi, mounts);
    mount.component.handleInput("\r");
    mount.component.handleInput(" "); // disable alpha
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
    expect(readRegistry(globalFile)).toEqual(before);
    mount.component.handleInput("\r"); // alpha detail
    for (const key of ["a", "v", "u", " ", "e", "h", "t"]) {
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
