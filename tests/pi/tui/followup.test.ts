import { describe, expect, it } from "vitest";
import { describePreview } from "../../../lib/cleanup-host.ts";
import { tagState } from "../../../lib/odd/index.ts";
import { resolveOddTarget } from "../../../lib/tui/actions.ts";
import type { ManagerTheme } from "../../../lib/tui/index.ts";
import { harness, managerData, sessionRow, workspaceRow } from "./helpers.ts";

const KEY = { up: "\u001b[A", down: "\u001b[B", enter: "\r", tab: "\t" };

function roleTheme(): { theme: ManagerTheme; seen: Array<{ role: string; text: string }> } {
  const seen: Array<{ role: string; text: string }> = [];
  return {
    seen,
    theme: {
      fg: (role, text) => {
        seen.push({ role, text });
        return text;
      },
      bold: (text) => text,
    },
  };
}

const ACTIVE = workspaceRow({ id: "ws-active", displayName: "active-work" });
const FINISHED = workspaceRow({
  id: "ws-finished",
  displayName: "finished-work",
  tags: tagState(false, true),
});
const CLOSED = workspaceRow({
  id: "ws-closed",
  displayName: "closed-work",
  closed: true,
  directoryExists: false,
  tags: tagState(true, false),
});
const CLOSED_FINISHED = workspaceRow({
  id: "ws-closed-finished",
  displayName: "closed-done",
  closed: true,
  directoryExists: false,
  tags: tagState(true, true),
});
const PRIMARY = workspaceRow({
  id: "primary:repo-1",
  displayName: "primary checkout",
  isPrimaryCheckout: true,
  provenance: "primary",
});

describe("ODD shortcut target resolution", () => {
  it("forwards the closed workspace-relative ODD path, never an existing primary copy", () => {
    expect(
      resolveOddTarget("odd/tasks/duplicate.md", "/worktrees/closed-one", "/primary/repo"),
    ).toBe("/worktrees/closed-one/odd/tasks/duplicate.md");
    expect(resolveOddTarget("odd/tasks/duplicate.md", null, "/primary/repo")).toBe(
      "/primary/repo/odd/tasks/duplicate.md",
    );
    expect(resolveOddTarget("/abs/odd/tasks/x.md", "/worktrees/closed-one", "/primary/repo")).toBe(
      "/abs/odd/tasks/x.md",
    );
  });
});

describe("panel tags, header counts and filters", () => {
  it("renders right-aligned glyph chips and truncates the title before them", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            id: "ws-finished-close",
            displayName: "a-very-long-workspace-title-that-should-truncate-before-the-tags",
            tags: tagState(true, true),
            odds: [{ path: "odd/tasks/feature.md", progress: "2/6 tasks", source: "current" }],
            delegationCount: 2,
          }),
        ],
      }),
      initial: { tagFilter: "all" },
    });
    const rendered = view.render(70);
    expect(rendered).toContain("✓ finished");
    expect(rendered).not.toContain("all ODD tasks are done");
    expect(rendered).not.toContain("× close");
    expect(rendered).not.toContain("● active");
    expect(rendered).not.toContain("● in progress");
    // The title is truncated on the same line before the right-aligned chips.
    expect(rendered).toMatch(/a-very-long[^\n]*…[^\n]*✓ finished/);
    for (const line of view.component.render(70)) {
      expect(line.length).toBeLessThanOrEqual(200);
    }
  });

  it("shows the ODD path and tasks progress on its own row, without (current)", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            displayName: "detail-work",
            odds: [{ path: "odd/tasks/feature.md", progress: "2/6 tasks", source: "current" }],
            delegationCount: 3,
          }),
        ],
      }),
    });
    const rendered = view.render();
    expect(rendered).toContain("odd/tasks/feature.md");
    expect(rendered).not.toContain("(current)");
    expect(rendered).toMatch(/ODD\s+odd\/tasks\/feature\.md[\s\S]*?tasks\s+2\/6/);
    expect(rendered).not.toMatch(/isolated\s+3/);
  });

  it("keeps (snapshot) only for historical ODD reads", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            displayName: "historical",
            odds: [
              { path: "odd/tasks/old.md", progress: "1/2 tasks", source: "historical_snapshot" },
            ],
          }),
        ],
      }),
    });
    expect(view.render()).toMatch(/odd\/tasks\/old\.md \(snapshot\)/);
  });

  it("shows in progress, finished and unfinished counts for the active scope and widens them with A", async () => {
    const other = workspaceRow({
      id: "ws-other",
      displayName: "other-active",
      repositoryId: "repo-2",
      tags: tagState(false, false),
    });
    const view = harness({
      data: managerData({
        repositoryId: "repo-1",
        projects: [
          { id: "repo-1", name: "this-project", isCurrent: true, workspaceCount: 4 },
          { id: "repo-2", name: "other-project", isCurrent: false, workspaceCount: 1 },
        ],
        workspaces: [PRIMARY, ACTIVE, FINISHED, CLOSED, CLOSED_FINISHED, other],
      }),
    });
    const headerOf = (text: string) =>
      text.split("\n").find((line: string) => line.includes("✦")) ?? "";
    // Default filter is `in progress`: only its own count shows in the header.
    // Buckets in repo-1: ACTIVE in progress, FINISHED + CLOSED_FINISHED finished,
    // CLOSED (closed, not finished) unfinished; PRIMARY is untagged and never counted.
    const currentScope = headerOf(view.render());
    expect(view.state().tagFilter).toBe("in progress");
    expect(currentScope).toContain("1 in progress");
    expect(currentScope).not.toContain("finished");
    expect(currentScope).not.toContain("unfinished");
    expect(currentScope).not.toContain("close");
    expect(currentScope).not.toContain("active");

    // F moves to finished: only the finished count shows.
    view.input("F");
    expect(view.state().tagFilter).toBe("finished");
    const filtered = headerOf(view.render());
    expect(filtered).toContain("2 finished");
    expect(filtered).not.toContain("in progress");
    expect(filtered).not.toContain("unfinished");

    // F moves to unfinished: only the unfinished count shows.
    view.input("F");
    expect(view.state().tagFilter).toBe("unfinished");
    const unfinishedHeader = headerOf(view.render());
    expect(unfinishedHeader).toContain("1 unfinished");
    expect(unfinishedHeader).not.toContain("in progress");
    expect(unfinishedHeader).not.toMatch(/\d finished/);

    // F moves to all: all three scope counts show.
    view.input("F");
    expect(view.state().tagFilter).toBe("all");
    const allCounts = headerOf(view.render());
    expect(allCounts).toContain("1 in progress");
    expect(allCounts).toContain("2 finished");
    expect(allCounts).toContain("1 unfinished");
    expect(allCounts).not.toContain("close");

    // A widens the scope while keeping the all filter: counts include the other project.
    view.input("a");
    await view.settle();
    const allScope = headerOf(view.render());
    expect(allScope).toContain("2 in progress");
    expect(allScope).toContain("2 finished");
    expect(allScope).toContain("1 unfinished");
    expect(allScope).not.toContain("close");
  });

  it("defaults to in progress and F cycles in progress -> finished -> unfinished -> all -> in progress, clamping selection", () => {
    const view = harness({
      data: managerData({
        workspaces: [PRIMARY, ACTIVE, FINISHED, CLOSED, CLOSED_FINISHED],
      }),
      initial: { workspaceIndex: 4 },
    });
    const show = () => view.render();
    // Default filter `in progress`: only in-progress workspaces are visible on open.
    expect(view.state().tagFilter).toBe("in progress");
    expect(show()).toContain("[f] status");
    expect(show()).toContain("active-work");
    expect(show()).toContain("primary checkout");
    expect(show()).not.toContain("closed-work");
    expect(show()).not.toContain("finished-work");
    expect(show()).not.toContain("closed-done");

    view.input("F");
    expect(view.state().tagFilter).toBe("finished");
    expect(view.state().workspaceIndex).toBeLessThan(3);
    expect(show()).toContain("[f] status");
    expect(show()).toContain("finished-work");
    expect(show()).toContain("closed-done");
    expect(show()).toContain("primary checkout");
    expect(show()).not.toContain("active-work");
    expect(show()).not.toContain("closed-work");
    const finishedHeader =
      show()
        .split("\n")
        .find((line) => line.includes("✦")) ?? "";
    expect(finishedHeader).toContain("finished");
    expect(finishedHeader).not.toContain("in progress");
    expect(finishedHeader).not.toContain("unfinished");
    expect(finishedHeader).not.toContain("close");

    view.input("F");
    expect(view.state().tagFilter).toBe("unfinished");
    expect(view.state().workspaceIndex).toBeLessThan(2);
    expect(show()).toContain("closed-work");
    expect(show()).toContain("primary checkout");
    expect(show()).not.toContain("active-work");
    expect(show()).not.toContain("finished-work");
    expect(show()).not.toContain("closed-done");
    const unfinishedOnlyHeader =
      show()
        .split("\n")
        .find((line) => line.includes("✦")) ?? "";
    expect(unfinishedOnlyHeader).toContain("1 unfinished");
    expect(unfinishedOnlyHeader).not.toContain("in progress");
    expect(unfinishedOnlyHeader).not.toMatch(/\d finished/);

    view.input("F");
    expect(view.state().tagFilter).toBe("all");
    expect(show()).toContain("[f] status");
    const allHeader =
      show()
        .split("\n")
        .find((line) => line.includes("✦")) ?? "";
    expect(allHeader).toContain("in progress");
    expect(allHeader).toContain("finished");
    expect(allHeader).toContain("unfinished");
    expect(allHeader).not.toContain("close");
    expect(show()).toContain("closed-work");
    expect(show()).toContain("closed-done");
    const allRows = show();
    for (const row of [
      "⌂ primary checkout",
      "○ active-work",
      "✓ finished-work",
      "○ closed-work",
      "✓ closed-done",
    ]) {
      expect(allRows.split(row).length - 1).toBe(1);
    }

    view.input("F");
    expect(view.state().tagFilter).toBe("in progress");
    expect(show()).toContain("active-work");
    expect(show()).not.toContain("finished-work");
    expect(show()).not.toContain("closed-work");
  });

  it("shows an unfinished empty state and header count when no closed-unfinished rows exist", () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE, FINISHED] }),
      initial: { tagFilter: "unfinished" },
    });
    const rendered = view.render();
    expect(rendered).toContain("no unfinished workspaces");
    expect(rendered).toContain("0 unfinished");
    expect(rendered).not.toContain("active-work");
  });

  it("tags an open not-finished workspace in progress and leaves the primary checkout untagged under every filter", () => {
    const openUnfinished = harness({ data: managerData({ workspaces: [ACTIVE] }) });
    expect(openUnfinished.render()).toContain("● in progress");
    expect(openUnfinished.render()).not.toContain("unfinished");

    const primary = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            id: "primary:repo-1",
            displayName: "primary checkout",
            isPrimaryCheckout: true,
            provenance: "primary",
            closed: true,
            tags: tagState(true, false),
          }),
        ],
      }),
    });
    const rendered = primary.render();
    expect(rendered).toContain("⌂ primary checkout");
    expect(rendered).toContain("0 in progress");
    expect(rendered).not.toContain("● in progress");
    expect(rendered).not.toContain("✓ finished");
    expect(rendered).not.toContain("○ unfinished");

    // The untagged primary stays listed under every tag filter while counts stay zero.
    for (const [countText, hiddenWord] of [
      ["0 finished", "in progress"],
      ["0 unfinished", "in progress"],
    ] as const) {
      primary.input("F");
      const filtered = primary.render();
      expect(filtered).toContain("⌂ primary checkout");
      expect(filtered).toContain(countText);
      expect(filtered).not.toContain(hiddenWord);
    }
    primary.input("F");
    const allFilter = primary.render();
    expect(allFilter).toContain("⌂ primary checkout");
    expect(allFilter).toContain("0 in progress");
    expect(allFilter).toContain("0 finished");
    expect(allFilter).toContain("0 unfinished");
  });

  it("shows explicit unfinished text on a non-selected unfinished row under filter all", () => {
    const spy = roleTheme();
    const paused = workspaceRow({
      id: "ws-paused",
      displayName: "paused-work",
      closed: true,
      directoryExists: false,
      tags: tagState(true, false),
    });
    const view = harness({
      data: managerData({ workspaces: [ACTIVE, paused] }),
      theme: spy.theme,
      initial: { tagFilter: "all", workspaceIndex: 0 },
    });
    const rendered = view.render();
    // ACTIVE stays focused, so the detail chip and the header count cannot supply the word:
    // the paused row line itself must carry `unfinished`, painted in the error role.
    const rowLine = rendered.split("\n").find((line) => line.includes("paused-work")) ?? "";
    expect(view.state().tagFilter).toBe("all");
    expect(rowLine).toContain("paused-work");
    expect(rowLine).toContain("unfinished");
    expect(rowLine).not.toContain("▸");
    expect(spy.seen).toContainEqual({ role: "error", text: "unfinished" });
    expect(spy.seen).toContainEqual({ role: "error", text: "○" });
  });

  it("paints every finished row tick in customMessageLabel, open, closed or current (S2)", () => {
    const spy = roleTheme();
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            id: "ws-fin-open",
            displayName: "open-finished",
            open: true,
            tags: tagState(false, true),
          }),
          workspaceRow({
            id: "ws-fin-current",
            displayName: "current-finished",
            isCurrent: true,
            open: true,
            tags: tagState(false, true),
          }),
          workspaceRow({
            id: "ws-fin-closed",
            displayName: "closed-finished",
            closed: true,
            directoryExists: false,
            tags: tagState(true, true),
          }),
        ],
      }),
      theme: spy.theme,
      initial: { tagFilter: "all" },
    });
    const rendered = view.render();
    expect(rendered).toContain("open-finished");
    expect(rendered).toContain("closed-finished");
    const tickRoles = spy.seen.filter((entry) => entry.text === "✓").map((entry) => entry.role);
    expect(tickRoles.length).toBeGreaterThanOrEqual(3);
    expect(new Set(tickRoles)).toEqual(new Set(["customMessageLabel"]));
    expect(spy.seen).not.toContainEqual({ role: "accent", text: "✓" });
    expect(spy.seen).not.toContainEqual({ role: "warning", text: "✓" });
  });

  it("search still narrows within the unfinished bucket", () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE, CLOSED, FINISHED] }),
      initial: { tagFilter: "all" },
    });
    view.input("/");
    for (const character of "closed-work") view.input(character);
    view.input(KEY.enter);
    const rendered = view.render();
    expect(rendered).toContain("closed-work");
    expect(rendered).not.toContain("active-work");
    expect(rendered).not.toContain("finished-work");
    expect(rendered).toContain("unfinished");
  });
});

describe("panel closed details, close/restore and ODD shortcut", () => {
  it("shows finished tag and the aligned close fact row below path on a finished closed row", () => {
    const view = harness({
      data: managerData({ workspaces: [CLOSED_FINISHED] }),
      initial: { tagFilter: "all" },
    });
    const rendered = view.render();
    expect(rendered).toContain("✓ finished");
    // The finished tag suffices: no redundant sentence line under the title.
    expect(rendered).not.toContain("✓ finished — all ODD tasks are done");
    expect(rendered).not.toContain("all ODD tasks are done");
    expect(rendered).not.toContain("× close");
    expect(rendered).not.toContain("● in progress");
    expect(rendered).not.toContain("○ unfinished");
    expect(rendered).not.toContain(
      "× close — worktree path removed; enter restores it from its kept branch",
    );
    expect(rendered).not.toContain("enter restores it from its kept branch");
    // Aligned fact row like branch/activity/path: `close` label, then the warning value.
    expect(rendered).toMatch(
      /path[^\n]*\n[^\n]*close\s+worktree path removed \(enter to restores\)/,
    );
    expect(rendered).toMatch(/close {5}worktree path removed \(enter to restores\)/);
    expect(rendered).toContain("[enter] restore");
    expect(rendered).toContain("[x] close");
  });

  it("carries the unfinished tag in the error role and aligned close fact row, with no close tag, on a closed-not-finished row", () => {
    const spy = roleTheme();
    const view = harness({
      data: managerData({ workspaces: [CLOSED] }),
      theme: spy.theme,
      initial: { tagFilter: "unfinished" },
    });
    const rendered = view.render();
    expect(rendered).toContain("○ unfinished");
    expect(rendered).not.toContain("● in progress");
    expect(rendered).not.toContain("● active");
    expect(rendered).not.toContain("× close");
    expect(rendered).not.toContain("✓ finished");
    expect(rendered).toMatch(
      /path[^\n]*\n[^\n]*close\s+worktree path removed \(enter to restores\)/,
    );
    expect(rendered).toMatch(/close {5}worktree path removed \(enter to restores\)/);
    expect(rendered).toContain("[enter] restore");
    // Never colour alone: the explicit unfinished word and the row glyph use `error`.
    expect(spy.seen).toContainEqual({ role: "error", text: "○ unfinished" });
    expect(spy.seen).toContainEqual({ role: "error", text: "○" });
    // The close fact row: dim label in the label column, warning role on the value only.
    expect(spy.seen).toContainEqual({ role: "dim", text: "close     " });
    expect(spy.seen).toContainEqual({
      role: "warning",
      text: "worktree path removed (enter to restores)",
    });
    expect(spy.seen).not.toContainEqual({
      role: "warning",
      text: "close worktree path removed (enter to restores)",
    });
  });

  it("keeps a closed finished row finished, never unfinished, with the tag and tasks intact and no sentence line", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            ...CLOSED_FINISHED,
            odds: [{ path: "odd/tasks/done.md", progress: "5/5 tasks", source: "current" }],
          }),
        ],
      }),
      initial: { tagFilter: "finished" },
    });
    const rendered = view.render();
    expect(rendered).toContain("✓ finished");
    expect(rendered).toMatch(/tasks\s+5\/5/);
    expect(rendered).not.toContain("✓ finished — all ODD tasks are done");
    expect(rendered).not.toContain("all ODD tasks are done");
    expect(rendered).not.toContain("unfinished");
    expect(rendered).not.toContain("● in progress");
  });

  it("paints only the close fact value in the warning role, its label dim like the other facts", () => {
    const spy = roleTheme();
    harness({
      data: managerData({ workspaces: [CLOSED_FINISHED] }),
      theme: spy.theme,
      initial: { tagFilter: "all" },
    }).render();
    expect(spy.seen).toContainEqual({ role: "dim", text: "close     " });
    expect(spy.seen).toContainEqual({
      role: "warning",
      text: "worktree path removed (enter to restores)",
    });
    expect(spy.seen).not.toContainEqual({
      role: "warning",
      text: "close worktree path removed (enter to restores)",
    });
  });

  it("X is labelled close and confirms with the core loss warning before force-closing", async () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE] }),
      actionResults: {
        previewWorktreeRemoval: {
          ok: true,
          message:
            "Remove 1 worktree? Losing 2 modified files, 1 unique commit, 1 isolated child worktree, 1 pending integration.",
        },
        deleteWorktree: { ok: true, message: "pi-workspaces: closed worktree" },
      },
    });
    expect(view.render()).toContain("[x] close");
    expect(view.render()).not.toContain("[x] delete");
    view.input("X");
    await view.settle();
    expect(view.calls).toContain("previewWorktreeRemoval:ws-active");
    expect(view.render()).toContain("Remove 1 worktree?");
    expect(view.render()).not.toContain("Branches");
    expect(view.calls.some((call) => call.startsWith("deleteWorktree"))).toBe(false);
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("deleteWorktree:ws-active:token");
  });

  it("Esc cancels a close confirmation and returns to the panel options", async () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE] }),
      actionResults: {
        previewWorktreeRemoval: {
          ok: true,
          message: "Remove 1 worktree?",
        },
      },
    });
    view.input("X");
    await view.settle();
    expect(view.render()).toContain("Remove 1 worktree?");

    view.input("\u001b");
    expect(view.render()).not.toContain("Remove 1 worktree?");
    expect(view.closed()).toBe(false);
    expect(view.render()).toContain("[x] close");
    expect(view.calls.some((call) => call.startsWith("deleteWorktree"))).toBe(false);

    // A second Esc, now with no dialog open, still closes the panel as before.
    view.input("\u001b");
    expect(view.closed()).toBe(true);
  });

  it("Enter on a closed row asks before restoring the worktree", async () => {
    const view = harness({
      data: managerData({ workspaces: [CLOSED] }),
      initial: { tagFilter: "unfinished" },
    });
    expect(view.render()).toContain("[enter] restore");
    view.input(KEY.enter);
    await view.settle();
    expect(view.render()).toContain("Restore workspace");
    expect(view.calls.some((call) => call.startsWith("restoreWorkspace"))).toBe(false);
    expect(view.closed()).toBe(false);
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("restoreWorkspace:ws-closed");
    expect(view.closed()).toBe(false);
  });

  it("blocks resuming a session of a closed workspace with a restore-first message", async () => {
    const closedWithSession = workspaceRow({
      id: "ws-closed-session",
      displayName: "closed-session-work",
      closed: true,
      directoryExists: false,
      tags: tagState(true, false),
      sessions: [sessionRow({ id: "s-closed", name: "closed chat" })],
      sessionCount: 1,
    });
    const view = harness({
      data: managerData({ workspaces: [closedWithSession] }),
      initial: { tagFilter: "all" },
    });
    view.input(KEY.tab);
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).not.toContain("resumeSession:s-closed");
    expect(view.render().toLowerCase()).toContain("closed");
    expect(view.render().toLowerCase()).toContain("restore");
  });

  it("o opens the focused workspace ODD and shows the legend hint only when applicable", async () => {
    const withOdd = workspaceRow({
      id: "ws-odd",
      displayName: "odd-work",
      odds: [{ path: "odd/tasks/odd-work.md", progress: "1/2 tasks", source: "current" }],
    });
    const withoutOdd = workspaceRow({ id: "ws-plain", displayName: "plain-work" });

    const first = harness({ data: managerData({ workspaces: [withOdd] }) });
    expect(first.render()).toContain("[o] odd");
    first.input("o");
    await first.settle();
    expect(first.calls).toContain("openOdd:odd/tasks/odd-work.md");
    expect(first.closed()).toBe(true);

    const second = harness({ data: managerData({ workspaces: [withoutOdd] }) });
    expect(second.render()).not.toContain("[o] odd");
    second.input("o");
    await second.settle();
    expect(second.calls).toEqual([]);
    expect(second.closed()).toBe(false);
    expect(second.render().toLowerCase()).toContain("no associated odd");
  });

  it("o works for closed rows and in all-projects scope", async () => {
    const closed = workspaceRow({
      id: "ws-closed-odd",
      displayName: "closed-odd",
      repositoryId: "repo-2",
      closed: true,
      directoryExists: false,
      tags: tagState(true, false),
      odds: [{ path: "odd/tasks/closed.md", progress: "unknown", source: "unknown" }],
    });
    const view = harness({
      data: managerData({
        repositoryId: "repo-1",
        projects: [
          { id: "repo-1", name: "this-project", isCurrent: true, workspaceCount: 1 },
          { id: "repo-2", name: "other-project", isCurrent: false, workspaceCount: 1 },
        ],
        workspaces: [ACTIVE, closed],
      }),
      initial: {
        allProjects: true,
        expandedProjects: ["repo-2"],
        tagFilter: "all",
        workspaceIndex: 2,
      },
    });
    view.input("o");
    await view.settle();
    expect(view.calls).toContain("openOdd:odd/tasks/closed.md");
    expect(view.closed()).toBe(true);
  });
});

describe("panel sessions fill the remaining body height", () => {
  it("fills all remaining body rows and varies the visible session count with the facts above", () => {
    const sessions = Array.from({ length: 30 }, (_, index) =>
      sessionRow({ id: `s-${index}`, name: `conversation-${index}` }),
    );
    const minimal = workspaceRow({
      id: "ws-minimal",
      displayName: "minimal",
      sessions,
      sessionCount: sessions.length,
    });
    const fat = workspaceRow({
      id: "ws-fat",
      displayName: "fat",
      lease: "another session",
      pendingMove: "/tmp/next",
      delegationCount: 2,
      odds: [
        { path: "odd/tasks/a.md", progress: "1/2 tasks", source: "current" },
        { path: "odd/tasks/b.md", progress: "1/2 tasks", source: "current" },
      ],
      sessions,
      sessionCount: sessions.length,
    });

    const countVisible = (view: ReturnType<typeof harness>) =>
      (view.render(120).match(/conversation-\d+/g) ?? []).length;

    const minimalView = harness({
      data: managerData({ workspaces: [minimal] }),
      viewport: 6,
    });
    const fatView = harness({ data: managerData({ workspaces: [fat] }), viewport: 6 });
    const minimalCount = countVisible(minimalView);
    const fatCount = countVisible(fatView);
    // bodyRows = viewport (6) + BODY_EXTRA_ROWS (10) = 16: far more than the old fixed window.
    expect(minimalCount).toBeGreaterThanOrEqual(10);
    expect(fatCount).toBeLessThan(minimalCount);
    expect(fatCount).toBeGreaterThanOrEqual(1);
  });

  it("scrolls the session window to keep the selected session visible", async () => {
    const sessions = Array.from({ length: 30 }, (_, index) =>
      sessionRow({ id: `s-${index}`, name: `conversation-${index}` }),
    );
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            id: "ws-scroll",
            displayName: "scroll",
            sessions,
            sessionCount: sessions.length,
          }),
        ],
      }),
      viewport: 6,
    });
    view.input(KEY.tab);
    for (let index = 0; index < 29; index += 1) view.input(KEY.down);
    const rendered = view.render(120);
    expect(rendered).toContain("conversation-29");
    expect(rendered).toContain("more above");
  });
});

describe("panel live colors are consistent across scopes", () => {
  it("paints current blue, another live session orange, and idle muted in both scopes", async () => {
    const blue = workspaceRow({
      id: "ws-blue",
      displayName: "blue-work",
      isCurrent: true,
      repositoryId: "repo-1",
      sessions: [sessionRow({ id: "s-blue", name: "blue chat", isCurrent: true })],
      sessionCount: 1,
    });
    const orange = workspaceRow({
      id: "ws-orange",
      displayName: "orange-work",
      open: true,
      repositoryId: "repo-1",
      sessions: [sessionRow({ id: "s-orange", name: "orange chat", open: true })],
      sessionCount: 1,
    });
    const idle = workspaceRow({ id: "ws-idle", displayName: "idle-work", repositoryId: "repo-1" });
    const spy = roleTheme();
    const view = harness({
      data: managerData({
        repositoryId: "repo-1",
        projects: [
          { id: "repo-1", name: "this-project", isCurrent: true, workspaceCount: 2 },
          { id: "repo-2", name: "other-project", isCurrent: false, workspaceCount: 1 },
        ],
        workspaces: [blue, orange, idle],
      }),
      theme: spy.theme,
    });
    view.render();
    expect(spy.seen).toEqual(
      expect.arrayContaining([
        { role: "accent", text: "●" },
        { role: "warning", text: "●" },
        { role: "muted", text: "○" },
      ]),
    );

    // Session rows themselves keep blue/orange in both views.
    spy.seen.length = 0;
    view.input(KEY.tab);
    view.render();
    expect(spy.seen).toContainEqual({ role: "accent", text: "●" });

    view.input(KEY.tab);
    view.input(KEY.down);
    view.input(KEY.tab);
    spy.seen.length = 0;
    view.render();
    expect(spy.seen).toContainEqual({ role: "warning", text: "●" });

    view.input(KEY.tab);
    view.input(KEY.up);
    view.input("a");
    await view.settle();
    view.input(KEY.enter);
    spy.seen.length = 0;
    view.render();
    expect(spy.seen).toEqual(
      expect.arrayContaining([
        { role: "accent", text: "●" },
        { role: "warning", text: "●" },
      ]),
    );
  });

  it("colours the primary checkout blue only when a session is current and orange when another session is there", () => {
    const primaryCurrent = workspaceRow({
      id: "primary:repo-1",
      displayName: "primary checkout",
      isPrimaryCheckout: true,
      provenance: "primary",
      isCurrent: true,
      sessions: [sessionRow({ id: "s-primary-current", name: "primary chat", isCurrent: true })],
      sessionCount: 1,
    });
    const spy = roleTheme();
    harness({
      data: managerData({ workspaces: [primaryCurrent] }),
      theme: spy.theme,
    }).render();
    expect(spy.seen).toContainEqual({ role: "accent", text: "⌂" });

    // The workspace flag alone never paints blue: with only a hollow/idle session
    // row (no session isCurrent) the primary checkout stays muted, never accent.
    const hollowSpy = roleTheme();
    harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            id: "primary:repo-1",
            displayName: "primary checkout",
            isPrimaryCheckout: true,
            provenance: "primary",
            isCurrent: true,
            sessions: [
              sessionRow({ id: "s-primary-hollow", name: "hollow chat", isCurrent: false }),
            ],
            sessionCount: 1,
          }),
        ],
      }),
      theme: hollowSpy.theme,
    }).render();
    expect(hollowSpy.seen).not.toContainEqual({ role: "accent", text: "⌂" });
    expect(hollowSpy.seen).toContainEqual({ role: "muted", text: "⌂" });

    const spy2 = roleTheme();
    harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            id: "primary:repo-1",
            displayName: "primary checkout",
            isPrimaryCheckout: true,
            provenance: "primary",
            isCurrent: false,
            open: true,
          }),
        ],
      }),
      theme: spy2.theme,
    }).render();
    expect(spy2.seen).toContainEqual({ role: "warning", text: "⌂" });
  });
});

describe("cleanup preview loss wording", () => {
  it("describes only uncommitted modified files; commits and children are not lost", () => {
    const preview = {
      scope: "project" as const,
      mode: "force" as const,
      groups: [
        {
          repositoryId: "repo-1",
          children: [],
          skippedRepos: [],
          workspaces: [
            {
              workspaceId: "ws-1",
              displayName: "work",
              path: "/tmp/work",
              branch: "work",
              lifecycle: "active",
              dirty: true,
              uncommitted: { modified: 2, untracked: 1 },
              loss: {
                workspaceId: "ws-1",
                displayName: "work",
                path: "/tmp/work",
                branch: "work",
                readable: true,
                dirty: true,
                untracked: true,
                conflicted: false,
                dirtyFiles: 2,
                dirtyCount: 2,
                untrackedFiles: 1,
                untrackedCount: 1,
                modifiedFiles: 1,
                conflictedFiles: 0,
                paths: ["a.txt", "b.txt"],
                notBackedUpFiles: 0,
                notBackedUp: [],
                uniqueCommits: 2,
                isolatedChildren: 1,
                isolatedChildIds: ["child-1"],
                pendingIntegrations: 1,
                pendingIntegrationIds: ["int-1"],
                hasLoss: true,
              },
              dirtyFiles: 2,
              untrackedFiles: 1,
              uniqueCommits: 2,
              isolatedChildren: 1,
              pendingIntegrations: 1,
              removable: true,
              reasons: [],
            },
          ],
        },
      ],
      totals: {
        repositories: 1,
        subagents: {
          total: 0,
          removable: 0,
          protected: 0,
          orphan: 0,
          reclaimableBytes: null,
        },
        workspaces: {
          removable: 1,
          total: 1,
          lossy: 1,
          modified: 2,
          untracked: 1,
          added: 0,
          removed: 0,
          reclaimableBytes: 1000,
          uniqueCommits: 2,
          isolatedChildren: 1,
          pendingIntegrations: 1,
        },
      },
    };
    const message = describePreview(preview as never);
    expect(message).toBe("Remove 1 worktree? Losing 2 modified files.");
    expect(message.length).toBeLessThanOrEqual(116);
  });
  it("exits cleanup without confirmation when nothing needs cleanup", async () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE] }),
      actionResults: {
        previewCleanup: {
          ok: true,
          message: "Cleanup: nothing to remove in this project. (scope: the current project)",
        },
      },
    });
    view.input("C");
    view.input(KEY.enter);
    view.input(KEY.enter);
    await view.settle();
    const rendered = view.render();
    expect(rendered).not.toContain("[enter] confirm");
    expect(rendered).toContain("nothing to remove");
    expect(view.calls.some((call) => call.startsWith("executeCleanup"))).toBe(false);
  });

  it("Esc cancels cleanup confirmation without closing the panel", async () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE] }),
      actionResults: {
        previewCleanup: { ok: true, message: "Cleanup: remove 1 worktree." },
      },
    });
    view.input("C");
    view.input(KEY.enter);
    view.input(KEY.enter);
    await view.settle();
    expect(view.render()).toContain("Cleanup: remove 1 worktree");
    view.input("\u001b");
    expect(view.render()).not.toContain("Cleanup: remove 1 worktree");
    expect(view.closed()).toBe(false);
    expect(view.render()).toContain("[c] cleanup");
  });

  it("keeps the scope header and esc fixed while the confirmation uses the reserved row under it", async () => {
    const view = harness({
      data: managerData({ workspaces: [CLOSED] }),
      initial: { tagFilter: "unfinished" },
    });
    const before = view.component.render(100);
    const headerBefore = before[1] ?? "";
    // The blank row between the header and the body is always there.
    expect((before[2] ?? "").slice(2, -2).trim()).toBe("");
    view.input(KEY.enter);
    const lines = view.component.render(100);
    const header = lines[1] ?? "";
    expect(header).toContain("✦ ");
    expect(header).toContain("esc");
    expect(header.indexOf("esc")).toBe(headerBefore.indexOf("esc"));
    expect(header).not.toContain("? Restore");
    expect(lines[2]).toContain("? Restore workspace closed-work?");
    expect(lines[2]).not.toContain("…");
    expect(lines.join("\n")).not.toContain("sessions become available again");
    // The confirmation never resizes the panel or adds a blank row above the keys.
    expect(lines.length).toBe(before.length);
    const keysRow = lines.findIndex((line) => line.includes("[enter] confirm"));
    expect(keysRow).toBeGreaterThan(3);
    expect(lines[keysRow - 1]).toContain("─");
    expect(lines[keysRow - 1]).not.toContain("[f] status");
  });

  it("hides Enter resume and blocks switching while another session is active in the workspace", async () => {
    const busy = workspaceRow({
      id: "ws-busy",
      displayName: "busy-ws",
      open: true,
      sessions: [
        sessionRow({ id: "s-old", name: "Old conversation" }),
        sessionRow({ id: "s-open", name: "Live conversation", open: true }),
      ],
      sessionCount: 2,
    });
    const view = harness({ data: managerData({ workspaces: [busy] }) });
    view.input(KEY.tab);
    const rendered = view.render();
    expect(rendered).not.toContain("[enter] resume");
    expect(rendered).toContain("[x] delete");
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toEqual([]);
    expect(view.render()).not.toContain("another session is already working in workspace busy-ws");
    expect(view.render()).not.toContain("blocked to avoid collisions");
  });

  it("shows notices under the header without moving esc, adding body rows or moving the legend", async () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE] }),
      actionResults: {
        previewWorktreeRemoval: { ok: false, message: "pi-workspaces: removal was refused" },
      },
    });
    const before = view.component.render(100);
    view.input("X");
    await view.settle();
    const after = view.component.render(100);
    expect(after.length).toBe(before.length);
    const header = after[1] ?? "";
    expect(header).toContain("✦ ");
    expect(header.indexOf("esc")).toBe((before[1] ?? "").indexOf("esc"));
    expect(after[2]).toContain("pi-workspaces: removal was refused");
    expect(after[2]).not.toContain("✦ ");
    expect(
      after.findIndex((line) => line.includes("pi-workspaces: removal was refused")),
    ).toBeLessThan(after.findIndex((line) => line.includes("[f] status")));
  });

  it("keeps every confirmation short enough to fit on its single line", async () => {
    const sessionView = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            id: "ws-sessions",
            sessions: [sessionRow({ id: "s-1", name: "First conversation" })],
            sessionCount: 1,
          }),
        ],
      }),
    });
    sessionView.input(KEY.tab);
    sessionView.input("X");
    const deleteLine = sessionView.component.render(120)[2];
    expect(deleteLine).toContain("? Delete conversation First conversation?");
    expect(deleteLine).not.toContain("…");

    const candidateView = harness({
      data: managerData({
        workspaces: [ACTIVE],
        integrations: [
          {
            id: "pi-1",
            status: "pending",
            role: "worker",
            parentWorkspaceId: "ws-active",
            workspaceName: "active-work",
            childPath: "/tmp/.workers/99da",
          } as never,
        ],
      }),
      initial: { pane: "sessions", candidateIndex: 0 },
    });
    candidateView.input("I");
    const integrateLine = candidateView.component.render(120)[2];
    expect(integrateLine).toContain("? Integrate candidate 99da?");
    expect(integrateLine).not.toContain("…");
    candidateView.input("\u001b");
    candidateView.input("X");
    const discardLine = candidateView.component.render(120)[2];
    expect(discardLine).toContain("? Discard candidate 99da?");
    expect(discardLine).not.toContain("…");
  });
});
