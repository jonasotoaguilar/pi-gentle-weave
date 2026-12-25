import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import oddExtension, { openOddPanel } from "../../extensions/odd.ts";
import { filesTuiHelpers, setFilesTuiLoader } from "../../lib/extension-support/files-seams.ts";
import { commitAll, createHarness, git, writeFileAt } from "../core/git/helpers.ts";
import {
  addOddWorktree,
  ctxFor,
  focusedRow,
  helpers,
  listRows,
  makeOddRepo,
  mountHost,
  rowLabels,
  textOf,
  waitFor,
} from "./helpers.ts";

const harness = createHarness();

beforeEach(() => {
  setFilesTuiLoader(async () => helpers);
});

const originalStateDir = process.env.PI_WORKSPACES_STATE_DIR;

afterEach(async () => {
  if (originalStateDir === undefined) delete process.env.PI_WORKSPACES_STATE_DIR;
  else process.env.PI_WORKSPACES_STATE_DIR = originalStateDir;
  await harness.cleanup();
});

interface OddCommandContext {
  cwd: string;
  ui: {
    notify: (text: string, level?: string) => void;
    select?: (title: string, options: string[]) => Promise<string | undefined>;
    custom?: (
      factory: (tui: unknown, theme: unknown, keys: unknown, done: unknown) => unknown,
      overlay: unknown,
    ) => Promise<unknown>;
  };
  sessionManager?: {
    getSessionId?: () => string;
    getBranch?: () => unknown;
    getEntries?: () => unknown;
  };
}

function loadOddExtension() {
  const commands = new Map<
    string,
    { description: string; handler: (args: string, ctx: OddCommandContext) => Promise<void> }
  >();
  const shortcuts = new Map<
    string,
    { description: string; handler: (...args: unknown[]) => void }
  >();
  oddExtension({
    registerCommand: (
      name: string,
      command: {
        description: string;
        handler: (args: string, ctx: OddCommandContext) => Promise<void>;
      },
    ) => {
      commands.set(name, command);
    },
    registerShortcut: (
      key: string,
      options: { description: string; handler: (...args: unknown[]) => void },
    ) => {
      shortcuts.set(key, options);
    },
  } as unknown as Parameters<typeof oddExtension>[0]);
  return { commands, shortcuts };
}

describe("/odd command registration", () => {
  it("registers the odd command and its alt+o shortcut", () => {
    const { commands, shortcuts } = loadOddExtension();
    expect(commands.has("odd")).toBe(true);
    const command = commands.get("odd");
    expect(typeof command?.handler).toBe("function");
    expect(command?.description).toContain("odd documents");
    expect(command?.description).toContain("list on the left");
    expect([...shortcuts.keys()]).toEqual(["alt+o"]);
    expect(shortcuts.get("alt+o")?.description).toContain("ODD panel");
  });

  it("refuses an argument outside odd/tasks without mounting the panel", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const { commands } = loadOddExtension();
    const host = mountHost();
    const notifications: Array<[string | undefined, string]> = [];
    host.ui.notify = (text: string, level?: string) => {
      notifications.push([level, text]);
    };
    const raw = join(repo, "odd", "README.md");
    await commands.get("odd")?.handler(raw, ctxFor(repo, host.ui) as never);
    expect(host.mounts).toHaveLength(0);
    expect(notifications).toEqual([["error", `Unknown option "${raw}". Use /odd.`]]);
  });

  it("reports a missing ODD name as ODD not found", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const { commands } = loadOddExtension();
    const host = mountHost();
    const notifications: Array<[string | undefined, string]> = [];
    const ui = { ...host.ui } as Record<string, unknown>;
    delete ui.custom;
    ui.notify = (text: string, level?: string) => {
      notifications.push([level, text]);
    };
    await commands.get("odd")?.handler("missing-odd", ctxFor(repo, ui) as never);
    expect(notifications).toEqual([["error", 'ODD not found: "missing-odd"']]);
  });
});

describe("/odd listing scope and source tags", () => {
  it("lists main, a registered worktree and an unregistered worktree with their source tags", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const registered = await addOddWorktree(
      fixture,
      "registered-wt",
      "feat/registered",
      "registered-odd",
      "BODY-REGISTERED",
    );
    await addOddWorktree(
      fixture,
      "unregistered-wt",
      "feat/unregistered",
      "unregistered-odd",
      "BODY-UNREGISTERED",
    );
    const { commands } = loadOddExtension();
    const host = mountHost();
    const pending = commands
      .get("odd")
      ?.handler("", ctxFor(repo, host.ui, { registeredRoots: [registered.root] }) as never);
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) return;
    await waitFor(
      () =>
        rowLabels(view, 220).includes("main-odd") &&
        rowLabels(view, 220).includes("unregistered-odd"),
      "the full listing",
    );
    const labels = rowLabels(view, 220);
    expect(labels).toEqual(
      expect.arrayContaining(["main-odd", "registered-odd", "unregistered-odd"]),
    );
    const rows = listRows(view, 220);
    const metaOf = (label: string) => rows.find((row) => row.label === label)?.meta;
    // The origin no longer rides the list row — it lives in the preview header.
    expect(metaOf("main-odd")).toBe("");
    expect(metaOf("registered-odd")).toBe("");
    expect(metaOf("unregistered-odd")).toBe("");
    view.handleInput("\u001b");
    await pending;
  });

  it("opens focused on a specific ODD path through the command argument", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const worktree = await addOddWorktree(
      fixture,
      "focus-wt",
      "feat/focus",
      "focus-odd",
      "BODY-FOCUSED-DOCUMENT",
    );
    const { commands } = loadOddExtension();
    const host = mountHost();
    const pending = commands.get("odd")?.handler(worktree.oddPath, ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) return;
    await waitFor(
      () => textOf(view).includes("BODY-FOCUSED-DOCUMENT"),
      "the focused document body",
    );
    expect(focusedRow(view, 220)?.label).toBe("focus-odd");
    expect(focusedRow(view, 220)?.meta).toBe("");
    expect(textOf(view, 220)).toContain("workspace: feat/focus");
    view.handleInput("\u001b");
    await pending;
  });

  it("exports openOddPanel(oddPath, ctx) so the workspace panel can open a focused ODD", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const worktree = await addOddWorktree(
      fixture,
      "api-wt",
      "feat/api",
      "api-odd",
      "BODY-OPENED-VIA-EXPORT",
    );
    const host = mountHost();
    const pending = openOddPanel(
      worktree.oddPath,
      ctxFor(repo, host.ui) as unknown as Parameters<typeof openOddPanel>[1],
    );
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) return;
    await waitFor(
      () => textOf(view).includes("BODY-OPENED-VIA-EXPORT"),
      "the focused document body",
    );
    expect(focusedRow(view)?.label).toBe("api-odd");
    view.handleInput("\u001b");
    await pending;
  });

  it("opens a closed workspace ODD from its kept branch instead of a same-named main ODD", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    await git(repo, ["checkout", "-q", "-b", "closed-odd-branch"]);
    await writeFileAt(
      repo,
      "odd/tasks/closed-only.md",
      "# Closed only\n\nBODY-CLOSED-ODD-FROM-BRANCH\n",
    );
    await commitAll(repo, "closed odd");
    await git(repo, ["checkout", "-q", "main"]);

    const stateDir = join(fixture.root, "odd-registry-state");
    mkdirSync(stateDir, { recursive: true });
    const closedRoot = join(fixture.root, ".workers", "closed-one");
    const db = new DatabaseSync(join(stateDir, "registry.db"));
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, path TEXT, branch TEXT, display_name TEXT)",
      );
      db.prepare("INSERT INTO workspaces (id, path, branch, display_name) VALUES (?, ?, ?, ?)").run(
        "ws-closed",
        closedRoot,
        "closed-odd-branch",
        "closed-one",
      );
    } finally {
      db.close();
    }
    process.env.PI_WORKSPACES_STATE_DIR = stateDir;

    const host = mountHost();
    const pending = openOddPanel(
      join(closedRoot, "odd/tasks/closed-only.md"),
      ctxFor(repo, host.ui) as unknown as Parameters<typeof openOddPanel>[1],
    );
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) return;
    await waitFor(
      () => textOf(view).includes("BODY-CLOSED-ODD-FROM-BRANCH"),
      "the closed branch ODD body",
    );
    expect(textOf(view)).toContain("closed-only");
    expect(focusedRow(view)?.label).toBe("closed-only");
    view.handleInput("\u001b");
    await pending;
  });
});

describe("/odd async opening and refresh", () => {
  it("opens instantly with a loading state and fills the list asynchronously", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const { commands } = loadOddExtension();
    const host = mountHost();
    // Make the TUI helper import already resolved so only repository discovery
    // remains asynchronous when the panel opens.
    await filesTuiHelpers();
    const pending = commands.get("odd")?.handler("", ctxFor(repo, host.ui) as never);
    // Let the command's own microtasks run; the git discovery needs the event
    // loop, so the overlay must already be mounted and painting loading.
    for (let i = 0; i < 50 && host.mounts.length === 0; i += 1) {
      await Promise.resolve();
    }
    expect(host.mounts).toHaveLength(1);
    const view = host.mounts[0]?.component;
    if (!view) return;
    expect(textOf(view)).toContain("loading…");
    await waitFor(
      () => rowLabels(view).includes("main-odd") && !textOf(view).includes("loading…"),
      "the loaded listing and document",
    );
    expect(textOf(view)).not.toContain("loading…");
    view.handleInput("\u001b");
    await pending;
  });

  it("lists a newly added ODD after closing and reopening the panel", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const { commands } = loadOddExtension();
    const host = mountHost();
    const pending = commands.get("odd")?.handler("", ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) return;
    await waitFor(() => rowLabels(view).includes("main-odd"), "the initial listing");
    const { writeFileAt } = await import("../core/git/helpers.ts");
    await writeFileAt(
      repo,
      "odd/tasks/new-odd.md",
      "# New ODD\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | todo |\n",
    );
    view.handleInput("r");
    expect(rowLabels(view)).not.toContain("new-odd");
    view.handleInput("\u001b");
    await pending;
    const reopened = commands.get("odd")?.handler("", ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length === 2, "the panel remounts");
    const next = host.mounts[1]?.component;
    if (!next) return;
    await waitFor(() => rowLabels(next).includes("new-odd"), "the refreshed listing");
    next.handleInput("\u001b");
    await reopened;
  });
});

describe("/odd view rendering basics", () => {
  it("renders the document markdown and the list in one frame", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const { commands } = loadOddExtension();
    const host = mountHost();
    const pending = commands.get("odd")?.handler("", ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) return;
    await waitFor(() => textOf(view).includes("Main ODD"), "the markdown content");
    const frame = textOf(view);
    expect(frame).toContain("✎ Odd");
    expect(frame).toContain("main-odd");
    expect(frame).toContain("Main ODD");
    expect(frame).toContain("tasks 1/1 · specs 1 · log 0 · workspace: main");
    expect(frame).toContain("esc close");
    view.handleInput("\u001b");
    await pending;
  });

  it("counts bold specs, bold logs and commit-hash task bullets in the header stats", async () => {
    const fixture = await harness.repo();
    const repo = fixture.repo;
    await git(repo, ["checkout", "-q", "-B", "main"]);
    await writeFileAt(
      repo,
      "odd/tasks/current-format.md",
      [
        "# Current format",
        "",
        "## Specs",
        "",
        "- **S1** — rule one",
        "- **S2** — rule two",
        "",
        "## Tasks",
        "",
        "- T1 [x] S1 — done. Route: inline. Commit: `250cec03`",
        "- T2 [x] S2 — only checked",
        "",
        "## Log",
        "",
        '- **L1** (user): "first"',
        "- **L2** (evidence): second",
        "",
      ].join("\n"),
    );
    await commitAll(repo, "init current format");
    const { commands } = loadOddExtension();
    const host = mountHost();
    const pending = commands.get("odd")?.handler("", ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) return;
    await waitFor(() => textOf(view).includes("Current format"), "the markdown content");
    const frame = textOf(view);
    expect(frame).toContain("tasks 1/2 · specs 2 · log 2");
    expect(frame).toContain("✓ T1");
    expect(frame).toContain("○ T2");
    view.handleInput("\u001b");
    await pending;
  });

  it("does not count Commit-column this branch placeholders as done in header or markers (S1)", async () => {
    const fixture = await harness.repo();
    const repo = fixture.repo;
    await git(repo, ["checkout", "-q", "-B", "main"]);
    await writeFileAt(
      repo,
      "odd/tasks/this-branch.md",
      [
        "# This branch",
        "",
        "## Specs",
        "",
        "- S1: scope",
        "",
        "## Tasks",
        "",
        "| ID | Task | Specs | Route | Commit |",
        "|---|---|---|---|---|",
        "| T1 | first | S1 | inline | this branch |",
        "| T2 | second | S1 | inline | this branch |",
        "",
        "## Log",
        "",
      ].join("\n"),
    );
    await commitAll(repo, "init this branch table");
    const { commands } = loadOddExtension();
    const host = mountHost();
    const pending = commands.get("odd")?.handler("", ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) return;
    await waitFor(() => textOf(view).includes("This branch"), "the markdown content");
    const frame = textOf(view);
    expect(frame).toContain("tasks 0/2");
    expect(frame).toContain("○ T1");
    expect(frame).toContain("○ T2");
    expect(frame).not.toContain("✓ T1");
    view.handleInput("\u001b");
    await pending;
  });

  it("shows tasks 0/0 (not unknown) for a readable doc with no recognizable task rows in the header", async () => {
    const fixture = await harness.repo();
    const repo = fixture.repo;
    await git(repo, ["checkout", "-q", "-B", "main"]);
    await writeFileAt(
      repo,
      "odd/tasks/garbled-format.md",
      [
        "# Garbled format",
        "",
        "## Specs",
        "",
        "- **S1** — rule one",
        "",
        "## Tasks",
        "",
        "| ID | Specs | Work |",
        "|---|---|---|",
        "| T1 | S1 | Work without a status column |",
        "",
        "## Log",
        "",
        '- **L1** (user): "first"',
        "",
      ].join("\n"),
    );
    await commitAll(repo, "init garbled format");
    const { commands } = loadOddExtension();
    const host = mountHost();
    const pending = commands.get("odd")?.handler("", ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) return;
    await waitFor(() => textOf(view).includes("Garbled format"), "the markdown content");
    const frame = textOf(view);
    expect(frame).toContain("tasks 0/0 · specs 1 · log 1");
    expect(frame).not.toContain("tasks unknown");
    view.handleInput("\u001b");
    await pending;
  });
});
