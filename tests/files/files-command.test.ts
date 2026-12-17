import { afterEach, beforeEach, describe, expect, it } from "vitest";
import filesExtension, { type FilesCommandContext, openFilesAt } from "../../extensions/files.ts";
import { setFilesAgentLoader, setFilesTuiLoader } from "../../lib/extension-support/files-seams.ts";
import { createHarness } from "../core/git/helpers.ts";
import {
  addPanelWorktree,
  ctxFor,
  helpers,
  makePanelRepo,
  mountHost,
  scopeRowCount,
  seedWorkerChildren,
  textOf,
  waitFor,
} from "./helpers.ts";

const harness = createHarness();
const originalStateDir = process.env.PI_WORKSPACES_STATE_DIR;

beforeEach(() => {
  setFilesTuiLoader(async () => helpers);
});

afterEach(async () => {
  setFilesAgentLoader(async () => ({
    highlightCode: (code: string) => code.split("\n"),
    getLanguageFromPath: () => undefined,
  }));
  if (originalStateDir === undefined) delete process.env.PI_WORKSPACES_STATE_DIR;
  else process.env.PI_WORKSPACES_STATE_DIR = originalStateDir;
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
    await commands.get("files")?.handler("/tmp", ctx);
    expect(notifications).toEqual([
      ["error", 'Unknown option "nope". Use /files with no argument.'],
      ["error", 'Unknown option "/tmp". Use /files with no argument.'],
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

  it("never lists worker child candidates in main or all, even when session-registered", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    await addPanelWorktree(fixture, "root-one", "feat/root");
    const workerChild = await addPanelWorktree(fixture, ".workers/child-one", "feat/child");
    const unregistered = await addPanelWorktree(fixture, ".workers/child-two", "feat/child-2");
    expect(unregistered).toBeTruthy();
    seedWorkerChildren(fixture, [workerChild, unregistered]);
    const { commands } = loadFilesExtension();
    const host = mountHost();
    const running = commands
      .get("files")
      ?.handler("", ctxFor(repo, host.ui, { registeredRoots: [workerChild] }));

    await waitFor(() => host.mounts.length >= 1, "the scope mount");
    const step = host.mounts[0]?.component;
    expect(step).toBeDefined();
    if (!step) return;
    expect(textOf(step)).not.toContain("child-one · feat/child");
    expect(textOf(step)).not.toContain("child-two · feat/child-2");

    step.handleInput("a");
    await waitFor(() => textOf(step).includes("root-one · feat/root"), "the wider list");
    expect(textOf(step)).toContain("root-one · feat/root");
    expect(textOf(step)).not.toContain("child-one · feat/child");
    expect(textOf(step)).not.toContain("child-two · feat/child-2");
    step.handleInput("\u001b");
    await running;
  });

  it("excludes an unregistered worker child and a deleted registered child from all", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    await addPanelWorktree(fixture, "root-keep", "feat/keep");
    const deletedChild = await addPanelWorktree(fixture, ".workers/gone", "feat/gone");
    const unregisteredChild = await addPanelWorktree(fixture, ".workers/hidden", "feat/hidden");
    seedWorkerChildren(fixture, [deletedChild, unregisteredChild]);
    const { rm } = await import("node:fs/promises");
    await rm(deletedChild, { recursive: true, force: true });
    const { commands } = loadFilesExtension();
    const host = mountHost();
    const running = commands
      .get("files")
      ?.handler("", ctxFor(repo, host.ui, { registeredRoots: [deletedChild] }));
    await waitFor(() => host.mounts.length >= 1, "the scope mount");
    const step = host.mounts[0]?.component;
    if (!step) return;
    step.handleInput("a");
    await waitFor(() => textOf(step).includes("root-keep · feat/keep"), "the wider list");
    const all = textOf(step);
    expect(all).toContain("root-keep · feat/keep");
    expect(all).not.toContain("gone · feat/gone");
    expect(all).not.toContain("hidden · feat/hidden");
    expect(unregisteredChild).toBeTruthy();
    step.handleInput("\u001b");
    await running;
  });

  it("keeps a manually created root under .workers (not a delegated child)", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    await addPanelWorktree(fixture, "ordinary-root", "feat/ordinary");
    const manualRoot = await addPanelWorktree(fixture, ".workers/manual-root", "feat/manual");
    expect(manualRoot).toBeTruthy();
    // No delegated child rows: both manual roots are roots and both show in all.
    seedWorkerChildren(fixture, []);
    const { commands } = loadFilesExtension();
    const host = mountHost();
    const running = commands.get("files")?.handler("", ctxFor(repo, host.ui));
    await waitFor(() => host.mounts.length >= 1, "the scope mount");
    const step = host.mounts[0]?.component;
    if (!step) return;
    step.handleInput("a");
    await waitFor(() => textOf(step).includes("ordinary-root · feat/ordinary"), "the wider list");
    const all = textOf(step);
    expect(all).toContain("ordinary-root · feat/ordinary");
    expect(all).toContain("manual-root · feat/manual");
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

  it("accepts spaces in the search query as fzf AND terms", async () => {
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
    for (const character of "read md") picker.handleInput(character);
    const rendered = textOf(picker);
    expect(rendered).toContain("› read md");
    expect(rendered).toContain("README.md");
    expect(rendered).not.toContain("a.js");
    picker.handleInput("\u001b");
    await running;
  });

  it("opens a worktree directly through the internal candidate entry point", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    const host = mountHost();
    const running = openFilesAt(repo, ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length >= 1, "the picker mount");
    expect(host.mounts).toHaveLength(1);
    const picker = host.mounts[0]?.component;
    expect(picker).toBeDefined();
    if (!picker) return;
    await waitFor(() => textOf(picker).includes("a.js"), "the listing");
    expect(textOf(picker)).toContain("README.md");
    picker.handleInput("\u001b");
    await running;
  });

  it("still opens a worker child directly through the internal candidate entry point", async () => {
    const fixture = await harness.repo();
    const repo = await makePanelRepo(fixture);
    const child = await addPanelWorktree(fixture, ".workers/candidate-one", "feat/candidate");
    seedWorkerChildren(fixture, [child]);
    const host = mountHost();
    const running = openFilesAt(child, ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length >= 1, "the picker mount");
    const picker = host.mounts[0]?.component;
    expect(picker).toBeDefined();
    if (!picker) return;
    await waitFor(() => textOf(picker).includes("x.js"), "the child listing");
    picker.handleInput("\u001b");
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
