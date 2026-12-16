import { afterEach, beforeEach, describe, expect, it } from "vitest";
import filesExtension, { type FilesCommandContext } from "../../extensions/files.ts";
import { setFilesAgentLoader, setFilesTuiLoader } from "../../lib/extension-support/files-seams.ts";
import { createHarness } from "../core/git/helpers.ts";
import {
  addPanelWorktree,
  ctxFor,
  helpers,
  makePanelRepo,
  mountHost,
  scopeRowCount,
  textOf,
  waitFor,
} from "./helpers.ts";

const harness = createHarness();

beforeEach(() => {
  setFilesTuiLoader(async () => helpers);
});

afterEach(async () => {
  setFilesAgentLoader(async () => ({
    highlightCode: (code: string) => code.split("\n"),
    getLanguageFromPath: () => undefined,
  }));
  await harness.cleanup();
});

function loadFilesExtension(overrides: Record<string, unknown> = {}) {
  const commands = new Map<
    string,
    { description: string; handler: (args: string, ctx: FilesCommandContext) => Promise<void> }
  >();
  const shortcuts = new Map<
    string,
    { description: string; handler: (...args: unknown[]) => void }
  >();
  filesExtension({
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
    registerShortcut: (key, options) => {
      shortcuts.set(key, options);
    },
    ...overrides,
  });
  return { commands, shortcuts };
}

describe("/files registration", () => {
  it("registers the files command and its default alt+p shortcut", () => {
    const { commands, shortcuts } = loadFilesExtension();
    expect(commands.has("files")).toBe(true);
    const command = commands.get("files");
    expect(typeof command?.handler).toBe("function");
    expect(command?.description).toContain("files");
    expect(command?.description).toContain("ctrl+e");
    expect([...shortcuts.keys()]).toEqual(["alt+p"]);
  });

  it("says so in one honest line on a host without an overlay", async () => {
    const { commands } = loadFilesExtension();
    const notifications: Array<[string | undefined, string]> = [];
    const ctx = {
      cwd: "/tmp",
      ui: { notify: (text: string, level?: string) => notifications.push([level, text]) },
    };
    await commands.get("files")?.handler("", ctx);
    expect(notifications).toEqual([
      ["info", "files: the file picker needs an interactive session with overlay support"],
    ]);
  });

  it("refuses an argument instead of opening the picker", async () => {
    const { commands } = loadFilesExtension();
    const notifications: Array<[string | undefined, string]> = [];
    const ctx = {
      cwd: "/tmp",
      ui: { notify: (text: string, level?: string) => notifications.push([level, text]) },
    };
    await commands.get("files")?.handler("nope", ctx);
    expect(notifications).toEqual([
      ["error", 'Unknown option "nope". Use /files with no argument.'],
    ]);
  });
});

describe("/files scope step", () => {
  it("offers main and the registered worktrees, with the main row first and not duplicated", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    const registered = await addPanelWorktree(fixture, "registered-one", "feat/reg");
    await addPanelWorktree(fixture, "owned-only", "feat/only");
    const { commands } = loadFilesExtension();
    const host = mountHost();
    const running = commands
      .get("files")
      ?.handler("", ctxFor(repo, host.ui, { registeredRoots: [registered] }));

    await waitFor(() => host.mounts.length >= 1, "the scope mount");
    const step = host.mounts[0]?.component;
    expect(step).toBeDefined();
    if (!step) return;
    const text = textOf(step);
    expect(text).toContain("main");
    expect(text).toContain("registered-one · feat/reg");
    expect(text).toContain("±1 file");
    expect(text).not.toContain("owned-only · feat/only");
    expect(scopeRowCount(step, "main")).toBe(1);
    expect(text).toContain("a all");

    step.handleInput("a");
    await waitFor(() => textOf(step).includes("owned-only · feat/only"), "the wider list");
    expect(textOf(step)).toContain("registered-one · feat/reg");
    expect(scopeRowCount(step, "main")).toBe(1);
    expect(textOf(step)).toContain("a registered");

    step.handleInput("\u001b");
    await running;
  });

  it("esc closes the scope step without opening the picker", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    const { commands } = loadFilesExtension();
    const host = mountHost();
    const running = commands.get("files")?.handler("", ctxFor(repo, host.ui));
    await waitFor(() => host.mounts.length >= 1, "the scope mount");
    host.mounts[0]?.component.handleInput("\u001b");
    await running;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(host.mounts).toHaveLength(1);
    expect(host.pasted).toEqual([]);
  });
});

describe("/files picker annotations and insertion", () => {
  it("opens main, browses its listing, and inserts the selected path", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    const { commands } = loadFilesExtension();
    const host = mountHost();
    const running = commands.get("files")?.handler("", ctxFor(repo, host.ui));
    await waitFor(() => host.mounts.length >= 1, "the scope mount");
    host.mounts[0]?.component.handleInput("\r");
    await waitFor(() => host.mounts.length >= 2, "the picker mount");
    const picker = host.mounts[1]?.component;
    expect(picker).toBeDefined();
    if (!picker) return;
    await waitFor(() => textOf(picker).includes("a.js"), "the listing");
    expect(textOf(picker)).toContain("README.md");
    picker.handleInput("\t");
    picker.handleInput("\r");
    expect(host.pasted).toEqual(["@README.md"]);
    await running;
  });

  it("a fragment and its comment become the ordered listing", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    const { commands } = loadFilesExtension();
    const host = mountHost();
    const running = commands.get("files")?.handler("", ctxFor(repo, host.ui));
    await waitFor(() => host.mounts.length >= 1, "the scope mount");
    host.mounts[0]?.component.handleInput("\r");
    await waitFor(() => host.mounts.length >= 2, "the picker mount");
    const picker = host.mounts[1]?.component;
    expect(picker).toBeDefined();
    if (!picker) return;
    await waitFor(() => textOf(picker).includes("a.js"), "the listing");
    await waitFor(() => textOf(picker).includes("# fixture"), "the preview");

    picker.handleInput("\u001b[C");
    picker.handleInput("\t");
    picker.handleInput("\t");
    for (const character of "check this") picker.handleInput(character);
    picker.handleInput("\r");
    expect(host.pasted).toEqual([]);
    expect(textOf(picker)).toContain("check this");
    picker.handleInput("\u001b[D");
    picker.handleInput("\r");
    expect(host.pasted).toEqual(["- @README.md:1-1 · check this"]);
    expect(host.notifications).toEqual([]);
    await running;
  });

  it("a whole-file comment lists the file with it", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    const { commands } = loadFilesExtension();
    const host = mountHost();
    const running = commands.get("files")?.handler("", ctxFor(repo, host.ui));
    await waitFor(() => host.mounts.length >= 1, "the scope mount");
    host.mounts[0]?.component.handleInput("\r");
    await waitFor(() => host.mounts.length >= 2, "the picker mount");
    const picker = host.mounts[1]?.component;
    expect(picker).toBeDefined();
    if (!picker) return;
    await waitFor(() => textOf(picker).includes("# fixture"), "the preview");
    picker.handleInput("\t");
    picker.handleInput("\u000e");
    for (const character of "whole file") picker.handleInput(character);
    picker.handleInput("\r");
    picker.handleInput("\u001b[D");
    picker.handleInput("\r");
    expect(host.pasted).toEqual(["- @README.md · whole file"]);
    await running;
  });

  it("browses a registered worktree and inserts its real absolute path", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    const worktree = await addPanelWorktree(fixture, "pick-me", "feat/pick");
    const { commands } = loadFilesExtension();
    const host = mountHost();
    const running = commands
      .get("files")
      ?.handler("", ctxFor(repo, host.ui, { registeredRoots: [worktree] }));
    await waitFor(() => host.mounts.length >= 1, "the scope mount");
    const step = host.mounts[0]?.component;
    expect(step).toBeDefined();
    if (!step) return;
    await waitFor(() => textOf(step).includes("pick-me · feat/pick"), "the worktree row");
    step.handleInput("\u001b[B");
    step.handleInput("\r");
    await waitFor(() => host.mounts.length >= 2, "the picker mount");
    const picker = host.mounts[1]?.component;
    expect(picker).toBeDefined();
    if (!picker) return;
    await waitFor(() => textOf(picker).includes("x.js"), "the worktree listing");
    picker.handleInput("\t");
    picker.handleInput("\r");
    expect(host.pasted).toEqual([`${worktree}/x.js`]);
    await running;
  });
});
