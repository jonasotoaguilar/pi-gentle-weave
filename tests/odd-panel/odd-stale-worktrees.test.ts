import { mkdirSync, rmSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import oddExtension from "../../extensions/odd.ts";
import { setFilesTuiLoader } from "../../lib/extension-support/files-seams.ts";
import { groupOddDocs } from "../../lib/odd-panel/odd-group.ts";
import { buildListing } from "../../lib/odd-panel/odd-listing.ts";
import { createOddView } from "../../lib/odd-panel/odd-view.ts";
import { parseWorktreePorcelain } from "../../lib/odd-panel/worktree-registry.ts";
import { commitAll, createHarness, git, writeFileAt } from "../core/git/helpers.ts";
import {
  addOddWorktree,
  ctxFor,
  helpers,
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

afterEach(async () => {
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
  return { commands };
}

describe("porcelain prunable/locked parsing", () => {
  it("marks prunable and locked entries and strips the branch ref prefix", () => {
    const text = [
      "worktree /repo/main",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /repo-A/stale",
      "HEAD def456",
      "branch refs/heads/stale-branch",
      "prunable gitdir file points to a non-existent location",
      "",
      "worktree /repo-A/live",
      "HEAD 789abc",
      "branch refs/heads/live-branch",
      "locked some reason",
      "",
      "worktree /repo-A/detached",
      "HEAD fedcba",
      "detached",
      "",
    ].join("\n");
    const entries = parseWorktreePorcelain(text) as unknown as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({ branch: "main", head: "abc123" });
    expect(entries[1]).toMatchObject({ branch: "stale-branch", prunable: true });
    expect(entries[2]).toMatchObject({ branch: "live-branch", locked: true });
    expect(entries[3]).toMatchObject({ detached: true, head: "fedcba" });
    expect(entries[1]?.prunable).toBe(true);
    expect(entries[2]?.locked).toBe(true);
  });

  it("parses prunable in the -z spelling", () => {
    const text =
      "worktree /repo-A/stale\0HEAD def456\0branch refs/heads/b1\0prunable gitdir missing\0\0";
    const entries = parseWorktreePorcelain(text) as unknown as Array<Record<string, unknown>>;
    expect(entries[0]?.prunable).toBe(true);
  });
});

describe("grouping stale and ephemeral worktrees", () => {
  it("excludes prunable worktrees and .workers/.children worktrees, keeps real worktrees, carries branch ref", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const real = await addOddWorktree(fixture, "real-wt", "feat/real", "real-odd", "BODY-REAL");
    // Ephemeral worker worktree with an uncommitted-only doc.
    const workerRoot = join(fixture.root, ".workers", "abc1");
    mkdirSync(join(fixture.root, ".workers"), { recursive: true });
    await git(repo, ["worktree", "add", "-q", "-b", "worker-abc1", workerRoot, "main"]);
    await writeFileAt(
      workerRoot,
      "odd/tasks/worker-only.md",
      "# Worker only\n\nBODY-WORKER-ONLY\n",
    );
    // Ephemeral child worktree with a committed doc.
    const childRoot = join(fixture.root, ".children", "def2");
    mkdirSync(join(fixture.root, ".children"), { recursive: true });
    await git(repo, ["worktree", "add", "-q", "-b", "child-def2", childRoot, "main"]);
    await writeFileAt(childRoot, "odd/tasks/child-only.md", "# Child only\n\nBODY-CHILD\n");
    await commitAll(childRoot, "add child-only");
    // A real worktree that then goes stale (directory removed, still registered).
    const stale = await addOddWorktree(
      fixture,
      "stale-wt",
      "feat/stale",
      "stale-odd",
      "BODY-STALE",
    );
    rmSync(stale.root, { recursive: true, force: true });

    const groups = await groupOddDocs({ repoRoot: repo, all: true, failClosed: true });
    expect(Array.isArray(groups)).toBe(true);
    if (!Array.isArray(groups)) return;
    const names = groups.flatMap((g: { docs: Array<{ name: string }> }) =>
      g.docs.map((d) => d.name),
    );
    expect(names).toContain("main-odd");
    expect(names).toContain("real-odd");
    expect(names).not.toContain("worker-only");
    expect(names).not.toContain("child-only");
    expect(names).not.toContain("stale-odd");

    const realGroup = groups.find((g: { checkoutName: string }) => g.checkoutName === "feat/real");
    expect(realGroup).toBeTruthy();
    expect(realGroup.branch).toBe("feat/real");
    expect(realGroup.ref).toBe("feat/real");
    const realDoc = realGroup.docs.find((d: { name: string }) => d.name === "real-odd");
    expect(realDoc.ref).toBe("feat/real");
    expect(realDoc.branch).toBe("feat/real");
    void real;
  });

  it("excludes locked worktrees in every scope", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const lockedRoot = join(fixture.root, "repo-worktrees", "locked-wt");
    mkdirSync(dirname(lockedRoot), { recursive: true });
    await git(repo, ["worktree", "add", "-q", "--lock", "-b", "feat/locked", lockedRoot, "main"]);
    await writeFileAt(
      lockedRoot,
      "odd/tasks/locked-odd.md",
      "# Locked\n\n## Specs\n\n- S1: locked\n\nBODY-LOCKED\n",
    );
    await commitAll(lockedRoot, "add locked-odd");
    const listed = parseWorktreePorcelain(
      await git(repo, ["worktree", "list", "--porcelain", "-z"]),
    ) as unknown as Array<{ path?: string; locked?: boolean }>;
    expect(listed.find((e) => e.path === lockedRoot)?.locked).toBe(true);
    for (const input of [
      { repoRoot: repo, all: true, failClosed: true },
      { repoRoot: repo, roots: [lockedRoot], failClosed: true },
      { repoRoot: repo, failClosed: true },
    ]) {
      const groups = await groupOddDocs(input);
      if (!Array.isArray(groups)) throw new Error("groups missing");
      const names = groups.flatMap((g: { docs: Array<{ name: string }> }) =>
        g.docs.map((d) => d.name),
      );
      expect(names).toContain("main-odd");
      expect(names).not.toContain("locked-odd");
    }
  });

  it("excludes a worktree whose directory was removed after listing as prunable", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const gone = await addOddWorktree(fixture, "gone-wt", "feat/gone", "gone-odd", "BODY-GONE");
    rmSync(gone.root, { recursive: true, force: true });
    const groups = await groupOddDocs({ repoRoot: repo, all: true, failClosed: true });
    if (!Array.isArray(groups)) throw new Error("groups missing");
    const names = groups.flatMap((g: { docs: Array<{ name: string }> }) =>
      g.docs.map((d) => d.name),
    );
    expect(names).toEqual(["main-odd"]);
  });

  it("carries the HEAD sha as ref for a detached worktree", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const root = join(fixture.root, "detached-wt");
    await git(repo, ["worktree", "add", "-q", "--detach", root, "main"]);
    await writeFileAt(root, "odd/tasks/detached-odd.md", "# Detached\n\nBODY-DETACHED\n");
    await commitAll(root, "detached odd");
    const head = (await git(root, ["rev-parse", "HEAD"])).trim();
    const groups = await groupOddDocs({ repoRoot: repo, all: true, failClosed: true });
    if (!Array.isArray(groups)) throw new Error("groups missing");
    const doc = groups
      .flatMap((g: { docs: Array<{ name: string; ref?: string }> }) => g.docs)
      .find((d) => d.name === "detached-odd");
    expect(doc?.ref).toBe(head);
  });
});

describe("listing carries branch ref", () => {
  it("copies branch/ref from docs and falls back to the group ref", () => {
    const result = buildListing({
      groups: [
        {
          checkoutName: "main",
          checkoutRoot: "/repo",
          isMain: true,
          branch: "main",
          ref: "main",
          docs: [{ name: "a-odd", docPath: "/repo/odd/tasks/a-odd.md", mtimeMs: 10 }],
        },
        {
          checkoutName: "feat/x",
          checkoutRoot: "/wt",
          isMain: false,
          branch: "feat/x",
          ref: "feat/x",
          docs: [
            {
              name: "b-odd",
              docPath: "/wt/odd/tasks/b-odd.md",
              mtimeMs: 20,
              branch: "feat/x",
              ref: "feat/x",
            },
          ],
        },
      ],
    });
    const entries = (
      result as unknown as { groups: Array<{ entries: Array<Record<string, unknown>> }> }
    ).groups.flatMap((g) => g.entries);
    expect(entries.find((e) => e.name === "a-odd")).toMatchObject({ branch: "main", ref: "main" });
    expect(entries.find((e) => e.name === "b-odd")).toMatchObject({
      branch: "feat/x",
      ref: "feat/x",
    });
  });
});

describe("view gone handling", () => {
  it("shows a neutral gone state (never raw ENOENT) and signals a reload", async () => {
    let reloads = 0;
    let viewRef: ReturnType<typeof createOddView> | null = null;
    const view = createOddView({
      groups: [
        {
          checkoutName: "main",
          checkoutRoot: "/repo",
          isMain: true,
          docs: [
            { name: "kept-odd", docPath: "/repo/odd/tasks/kept-odd.md", mtimeMs: 20 },
            { name: "ghost-odd", docPath: "/repo/odd/tasks/ghost-odd.md", mtimeMs: 10 },
          ],
        },
      ],
      helpers,
      theme: {
        fg: (_r: string, t: string) => t,
        bg: (_r: string, t: string) => t,
        bold: (t: string) => t,
      } as never,
      rowsAvailable: () => 20,
      requestRender: () => {},
      loadDoc: async (doc: unknown) => {
        const name = (doc as { name?: string })?.name;
        if (name === "ghost-odd")
          return {
            ok: false,
            error: "ENOENT: no such file or directory, open '/repo/odd/tasks/ghost-odd.md'",
            gone: true,
          };
        return { ok: true, text: "# Kept\n" };
      },
      reloadDocs: async () => {
        reloads += 1;
        viewRef?.applyGroups([
          {
            checkoutName: "main",
            checkoutRoot: "/repo",
            isMain: true,
            docs: [{ name: "kept-odd", docPath: "/repo/odd/tasks/kept-odd.md", mtimeMs: 20 }],
          },
        ]);
      },
    });
    viewRef = view;
    // Focus starts on the newest (kept-odd); move down to ghost-odd.
    view.handleInput("\u001b[B");
    await waitFor(() => reloads >= 1, "reload signalled for gone doc");
    await waitFor(
      () => !rowLabels(view as never).includes("ghost-odd"),
      "ghost row dropped after reload",
    );
    const frame = textOf(view as never);
    expect(frame).not.toContain("ENOENT");
    expect(frame).not.toContain("unreadable:");
    expect(rowLabels(view as never)).toContain("kept-odd");
  });

  it("does not lock a gone entry forever: a later listing revalidates it", async () => {
    let present = false;
    const view = createOddView({
      groups: [
        {
          checkoutName: "main",
          checkoutRoot: "/repo",
          isMain: true,
          docs: [{ name: "only-odd", docPath: "/repo/odd/tasks/only-odd.md", mtimeMs: 10 }],
        },
      ],
      helpers,
      theme: {
        fg: (_r: string, t: string) => t,
        bg: (_r: string, t: string) => t,
        bold: (t: string) => t,
      } as never,
      rowsAvailable: () => 20,
      requestRender: () => {},
      loadDoc: async () =>
        present
          ? { ok: true, text: "# Back again\n\nBODY-BACK\n" }
          : {
              ok: false,
              error: "ENOENT: no such file or directory, open '/repo/odd/tasks/only-odd.md'",
              gone: true,
            },
      reloadDocs: async () => {},
    });
    await waitFor(
      () =>
        !textOf(view as never).includes("ENOENT") &&
        textOf(view as never).includes("no longer available"),
      "neutral gone state",
    );
    expect(textOf(view as never)).not.toContain("unreadable:");
    present = true;
    view.applyGroups([
      {
        checkoutName: "main",
        checkoutRoot: "/repo",
        isMain: true,
        docs: [{ name: "only-odd", docPath: "/repo/odd/tasks/only-odd.md", mtimeMs: 10 }],
      },
    ]);
    await waitFor(() => textOf(view as never).includes("BODY-BACK"), "revalidated doc body");
  });
});

describe("/odd deleted-between-listing-and-read", () => {
  it("reads a committed doc from Git objects after its worktree dir is removed, with no ENOENT", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const wt = await addOddWorktree(
      fixture,
      "branch-wt",
      "feat/branch-only",
      "branch-only",
      "BODY-BRANCH-ONLY",
    );
    // Keep main focused first: make main the newest doc, branch doc older.
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(repo, "odd", "tasks", "main-odd.md"), future, future);
    const past = new Date(Date.now() - 60_000);
    utimesSync(wt.oddPath, past, past);

    const { commands } = loadOddExtension();
    const host = mountHost();
    const pending = commands.get("odd")?.handler("", ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) throw new Error("no view");
    await waitFor(() => rowLabels(view, 220).includes("branch-only"), "branch-only listed");
    rmSync(wt.root, { recursive: true, force: true });
    view.handleInput("\u001b[B");
    await waitFor(() => textOf(view, 220).includes("BODY-BRANCH-ONLY"), "branch blob preview");
    const frame = textOf(view, 220);
    expect(frame).not.toContain("ENOENT");
    expect(frame).not.toContain("unreadable:");
    view.handleInput("\u001b");
    await pending;
  });

  it("drops a never-committed doc whose worktree is removed, with no raw ENOENT", async () => {
    const fixture = await harness.repo();
    const repo = await makeOddRepo(fixture);
    const wtRoot = join(fixture.root, "ghost-wt");
    await git(repo, ["worktree", "add", "-q", "-b", "feat/ghost", wtRoot, "main"]);
    await writeFileAt(wtRoot, "odd/tasks/ghost-odd.md", "# Ghost\n\nBODY-GHOST-NEVER-COMMITTED\n");
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(repo, "odd", "tasks", "main-odd.md"), future, future);
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(wtRoot, "odd", "tasks", "ghost-odd.md"), past, past);

    const { commands } = loadOddExtension();
    const host = mountHost();
    const pending = commands.get("odd")?.handler("", ctxFor(repo, host.ui) as never);
    await waitFor(() => host.mounts.length === 1, "the panel mounts");
    const view = host.mounts[0]?.component;
    if (!view) throw new Error("no view");
    await waitFor(() => rowLabels(view, 220).includes("ghost-odd"), "ghost listed");
    rmSync(wtRoot, { recursive: true, force: true });
    view.handleInput("\u001b[B");
    await waitFor(() => !rowLabels(view, 220).includes("ghost-odd"), "ghost dropped after reload");
    const frame = textOf(view, 220);
    expect(frame).not.toContain("ENOENT");
    expect(frame).not.toContain("unreadable:");
    expect(frame).not.toContain("BODY-GHOST-NEVER-COMMITTED");
    view.handleInput("\u001b");
    await pending;
  });
});
