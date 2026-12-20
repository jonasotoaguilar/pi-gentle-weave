import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type CommandDeps, registerWorkspaceCommands } from "../../lib/commands.ts";
import {
  CONTENT_QUALITY_EXCLUDE_MARKER_OFF,
  CONTENT_QUALITY_EXCLUDE_MARKER_ON,
  readContentQualityToggle,
} from "../../lib/content-quality/toggle.ts";
import { commitAll, createHarness, writeFileAt } from "../core/git/helpers.ts";

const harness = createHarness();
let repo = "";
let root = "";
let prevGlobal: string | undefined;
let prevNoSystem: string | undefined;

beforeAll(() => {
  prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
});
beforeEach(async () => {
  const fixture = await harness.repo();
  repo = fixture.repo;
  root = fixture.root;
  await writeFileAt(repo, "README.md", "hi\n");
  await commitAll(repo, "base");
});
afterEach(async () => {
  await harness.cleanup();
});

type Handler = (args: string, ctx: never) => Promise<void>;

interface Setup {
  handler: Handler;
  notes: Array<{ kind?: string | undefined; message: string }>;
  toggles: Array<{ cwd: string; marker: string }>;
  ctx: (cwd: string) => unknown;
}

function setup(deps: Partial<CommandDeps> = {}): Setup {
  const handlers = new Map<string, Handler>();
  const descriptions = new Map<string, string>();
  registerWorkspaceCommands(
    {
      registerCommand: (name: string, def: { description?: string; handler: Handler }) => {
        handlers.set(name, def.handler);
        descriptions.set(name, def.description ?? "");
      },
    } as never,
    {
      state: () => null,
      onContentQualityToggle: (cwd, marker) => {
        toggles.push({ cwd, marker });
      },
      ...deps,
    },
  );
  const handler = handlers.get("content-quality");
  if (!handler) throw new Error("content-quality not registered");
  expect(descriptions.get("content-quality") ?? "").toContain("info/exclude marker");
  expect(descriptions.get("content-quality") ?? "").toContain("↑↓/j/k choose");
  expect(descriptions.get("content-quality") ?? "").toContain("enter applies");
  expect(descriptions.get("content-quality") ?? "").toContain("esc cancels");
  expect(descriptions.get("content-quality") ?? "").toContain("on|off|reset|status");
  const notes: Setup["notes"] = [];
  const toggles: Setup["toggles"] = [];
  const ctx = (cwd: string) => ({
    cwd,
    ui: { notify: (message: string, kind?: string) => notes.push({ kind, message }) },
  });
  return { handler, notes, toggles, ctx };
}

async function excludeText(): Promise<string> {
  const marker = await readContentQualityToggle(repo);
  if (marker.excludePath === undefined) return "";
  return readFile(marker.excludePath, "utf8").catch(() => "");
}

function countLine(text: string, line: string): number {
  return text.split("\n").filter((l) => l === line).length;
}

describe("/content-quality command", () => {
  it("status with no args reports hooks off by default with source and usage", async () => {
    const { handler, notes, ctx } = setup();
    await handler("", ctx(repo) as never);
    const note = notes.at(-1);
    expect(note?.kind).toBe("info");
    expect(note?.message).toContain("hooks off");
    expect(note?.message).toContain("default off");
    expect(note?.message).toContain("/content-quality on|off|reset");
    expect(await excludeText()).not.toContain("content-quality:");
  });

  it("status arg reports the config source when config turns hooks on", async () => {
    const { handler, notes, ctx } = setup({
      contentQualityInfo: () => ({ configEnabled: true, configSource: "project config" }),
    });
    await handler("status", ctx(repo) as never);
    expect(notes.at(-1)?.message).toContain("hooks on");
    expect(notes.at(-1)?.message).toContain("project config");
  });

  it("on writes the marker, notifies it overrides config and updates the session", async () => {
    const { handler, notes, toggles, ctx } = setup();
    await handler("on", ctx(repo) as never);
    expect(notes.at(-1)?.kind).toBe("info");
    expect(notes.at(-1)?.message).toContain("hooks on");
    expect(notes.at(-1)?.message).toContain("overrides config");
    expect(countLine(await excludeText(), CONTENT_QUALITY_EXCLUDE_MARKER_ON)).toBe(1);
    expect(toggles).toEqual([{ cwd: repo, marker: "on" }]);

    await handler("", ctx(repo) as never);
    expect(notes.at(-1)?.message).toContain("hooks on");
    expect(notes.at(-1)?.message).toContain("per-repo marker on");
  });

  it("off writes the off marker and status names it", async () => {
    const { handler, notes, toggles, ctx } = setup({
      contentQualityInfo: () => ({ configEnabled: true, configSource: "global config" }),
    });
    await handler("off", ctx(repo) as never);
    expect(notes.at(-1)?.message).toContain("hooks off");
    expect(countLine(await excludeText(), CONTENT_QUALITY_EXCLUDE_MARKER_OFF)).toBe(1);
    expect(toggles.at(-1)).toEqual({ cwd: repo, marker: "off" });

    await handler("status", ctx(repo) as never);
    expect(notes.at(-1)?.message).toContain("hooks off");
    expect(notes.at(-1)?.message).toContain("per-repo marker off");
  });

  it("reset clears the marker and falls back to config", async () => {
    const { handler, notes, toggles, ctx } = setup({
      contentQualityInfo: () => ({ configEnabled: true, configSource: "project config" }),
    });
    await handler("on", ctx(repo) as never);
    await handler("reset", ctx(repo) as never);
    expect(notes.at(-1)?.message).toContain("cleared");
    expect(notes.at(-1)?.message).toContain("hooks on");
    expect(notes.at(-1)?.message).toContain("project config");
    expect(countLine(await excludeText(), CONTENT_QUALITY_EXCLUDE_MARKER_ON)).toBe(0);
    expect(toggles.at(-1)).toEqual({ cwd: repo, marker: "never" });
  });

  it("invalid arg is a usage error listing every form and writes nothing", async () => {
    const { handler, notes, toggles, ctx } = setup();
    await handler("loud", ctx(repo) as never);
    const note = notes.at(-1);
    expect(note?.kind).toBe("error");
    expect(note?.message).toContain("/content-quality");
    expect(note?.message).toContain("/content-quality on");
    expect(note?.message).toContain("/content-quality off");
    expect(note?.message).toContain("/content-quality reset");
    expect(await excludeText()).not.toContain("content-quality:");
    expect(toggles).toEqual([]);
  });

  it("outside a git repository every form is a readable error and nothing is written", async () => {
    const plain = join(root, "plain");
    await mkdir(plain, { recursive: true });
    const { handler, notes, toggles, ctx } = setup();
    await handler("on", ctx(plain) as never);
    expect(notes.at(-1)?.kind).toBe("error");
    expect(notes.at(-1)?.message.toLowerCase()).toContain("not a git");
    await handler("", ctx(plain) as never);
    expect(notes.at(-1)?.kind).toBe("error");
    expect(notes.at(-1)?.message.toLowerCase()).toContain("not a git");
    expect(existsSync(join(plain, ".gitignore"))).toBe(false);
    expect(toggles).toEqual([]);
  });
});
