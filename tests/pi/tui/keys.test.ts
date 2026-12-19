import { describe, expect, it } from "vitest";
import { harness, managerData, sessionRow, workspaceRow } from "./helpers.ts";

const KEY = {
  up: "\u001b[A",
  down: "\u001b[B",
  tab: "\t",
  enter: "\r",
  escape: "\u001b",
  backspace: "\u007f",
};

const WORKSPACE = workspaceRow({
  id: "ws-1",
  displayName: "identified-work",
  status: "active",
  sessions: [sessionRow({ id: "s-1", name: "First conversation" })],
  sessionCount: 1,
});

const PRIMARY = workspaceRow({
  id: "primary:repo",
  displayName: "primary checkout",
  isPrimaryCheckout: true,
  status: "active",
  provenance: "primary",
  path: "/repo",
  branch: null,
  sessions: [sessionRow({ id: "s-old", name: "before the plugin" })],
  sessionCount: 1,
});

describe("/workspace manager key bindings", () => {
  it("moves between the columns with the arrows, without a legend entry", async () => {
    const view = harness({ data: managerData({ workspaces: [WORKSPACE] }) });

    view.input("\u001b[C");
    expect(view.state().pane).toBe("sessions");
    view.input("\u001b[D");
    expect(view.state().pane).toBe("workspaces");

    // The legend names the single focus glyph, plainly `altern` and first; the column
    // arrows stay hidden accelerators.
    const rendered = view.render();
    expect(rendered).toContain("[⇄] altern");
    expect(rendered).not.toContain("altern focus");
    expect(rendered.indexOf("[⇄] altern")).toBeLessThan(rendered.indexOf("[enter] files"));
    expect(rendered).not.toContain("[↑↓]");
    expect(rendered).not.toContain("[↑↓] move");
    expect(rendered).not.toContain("move");
    expect(rendered).not.toContain("navigate");
    expect(rendered).not.toContain("[←]");
    expect(rendered).not.toContain("[→]");
    expect(rendered).not.toContain("[Tab]");
  });

  it("does not enter the empty right pane when no workspace is selected", () => {
    const view = harness({ data: managerData({ workspaces: [] }) });
    expect(view.render()).toContain("no workspaces");

    view.input("\u001b[C");
    expect(view.state().pane).toBe("workspaces");
  });

  it("X deletes the selected conversation after a confirmation that names it", async () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            id: "ws-1",
            sessions: [
              sessionRow({ id: "s-1", name: "First conversation" }),
              sessionRow({ id: "s-2", name: "Second conversation" }),
            ],
            sessionCount: 2,
          }),
        ],
      }),
    });
    view.input(KEY.tab);
    expect(view.state().pane).toBe("sessions");

    view.input("X");
    expect(view.render()).toContain("Delete conversation First conversation?");
    expect(view.calls).toEqual([]);

    view.input(KEY.enter);
    await view.settle();
    expect(view.calls.filter((call) => call.startsWith("deleteSession"))).toEqual([
      "deleteSession:s-1",
    ]);
  });

  it("refuses to delete the conversation the session is running in", async () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            id: "ws-1",
            sessions: [sessionRow({ id: "s-current", name: "This one", isCurrent: true })],
            sessionCount: 1,
          }),
        ],
      }),
    });
    view.input(KEY.tab);

    view.input("X");
    expect(view.render()).toContain("it cannot be deleted here");
    expect(view.calls).toEqual([]);
  });

  it("Enter on the primary checkout row opens its worktree in /files, like every worktree row", async () => {
    const view = harness({ data: managerData({ workspaces: [PRIMARY, WORKSPACE] }) });
    expect(view.calls).toEqual([]);
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("openWorkspaceFiles:primary:repo:/repo");
    expect(view.closed()).toBe(true);
  });

  it("hides enter files and blocks Enter on rows from another project in the all-projects view", async () => {
    const other = workspaceRow({
      id: "ws-other-project",
      displayName: "other-project-work",
      repositoryId: "repo-2",
      path: "/tmp/other/work",
      sessions: [sessionRow({ id: "s-other", name: "Other chat" })],
      sessionCount: 1,
    });
    const view = harness({
      data: managerData({
        repositoryId: "repo-1",
        projects: [
          { id: "repo-1", name: "this-project", isCurrent: true, workspaceCount: 0 },
          { id: "repo-2", name: "other-project", isCurrent: false, workspaceCount: 1 },
        ],
        workspaces: [other],
      }),
      initial: { allProjects: true, expandedProjects: ["repo-2"], workspaceIndex: 1 },
    });
    expect(view.render()).toContain("other-project-work");
    expect(view.render()).not.toContain("[enter] files");
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toEqual([]);
    expect(view.closed()).toBe(false);
  });

  it("Enter on a workspace row opens that worktree in /files consistently", async () => {
    const target = workspaceRow({
      id: "ws-2",
      displayName: "target",
      status: "active",
      path: "/tmp/managed/target",
      sessions: [sessionRow({ id: "only-one", name: "The only conversation" })],
      sessionCount: 1,
    });
    const view = harness({ data: managerData({ workspaces: [WORKSPACE, target] }) });
    view.input(KEY.down);
    expect(view.render()).toContain("[enter] files");
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("openWorkspaceFiles:ws-2:/tmp/managed/target");
    expect(view.closed()).toBe(true);
  });

  it("searches workspaces with space-separated terms like the other pickers", async () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({ id: "ws-search", displayName: "odd-worktree", status: "active" }),
          workspaceRow({ id: "ws-other", displayName: "unrelated-one", status: "active" }),
        ],
      }),
    });
    view.input("/");
    for (const character of "odd wortree") view.input(character);
    view.input("\r");
    const rendered = view.render();
    expect(rendered).toContain("odd-worktree");
    expect(rendered).not.toContain("unrelated-one");
  });

  it("C asks for scope, then mode, previews, and confirms before executing", async () => {
    const view = harness({
      data: managerData({ workspaces: [WORKSPACE] }),
      actionResults: {
        previewCleanup: { ok: true, message: "eligible=1 protected=0" },
        executeCleanup: { ok: true, message: "removed=1 sessions-deleted=0" },
      },
    });

    view.input("C");
    expect(view.render()).toContain("Cleanup scope");
    view.input(KEY.down); // All registered projects
    view.input(KEY.enter);
    expect(view.render()).toContain("Cleanup mode");
    view.input(KEY.down); // Force: also discard uncommitted changes
    view.input(KEY.enter);
    await view.settle();

    expect(view.calls).toContain("previewCleanup:global:force");
    expect(view.render()).toContain("eligible=1 protected=0");
    expect(view.calls.some((call) => call.startsWith("executeCleanup:"))).toBe(false);

    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("executeCleanup:global:token:force");
    expect(view.render()).toContain("removed=1");
  });

  it("shows recoverable errors instead of throwing and keeps the manager open", async () => {
    const view = harness({
      data: managerData({ workspaces: [WORKSPACE] }),
      actionResults: {
        deleteSession: {
          ok: false,
          message: "pi-workspaces: another Pi has that conversation open",
        },
      },
    });

    view.input("\t");
    view.input("X");
    view.input("\r");
    await view.settle();

    expect(view.render()).toContain("another Pi has that conversation open");
    expect(view.closed()).toBe(false);
  });

  it("X on a worktree row asks to delete that worktree with its own warning", async () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({ id: "ws-1", displayName: "feature-x", status: "active" }),
          workspaceRow({
            id: "primary:repo",
            displayName: "primary checkout",
            isPrimaryCheckout: true,
            provenance: "primary",
          }),
        ],
      }),
      actionResults: {
        previewWorktreeRemoval: {
          ok: true,
          message:
            "Cleanup: remove 1 worktree, losing 2 lines of uncommitted changes (+1 −1). Frees 12 MB.",
        },
        deleteWorktree: { ok: true, message: "pi-workspaces: removed worktree /tmp/ws-1" },
      },
    });

    // The checkout leads the rail; the worktree is right under it.
    view.input("\u001b[B");
    view.input("X");
    await view.settle();
    expect(view.calls).toContain("previewWorktreeRemoval:ws-1");
    expect(view.render()).toContain("Cleanup: remove 1 worktree");
    expect(view.calls.some((call) => call.startsWith("deleteWorktree"))).toBe(false);

    view.input("\r");
    await view.settle();
    expect(view.calls).toContain("deleteWorktree:ws-1:token");

    // The project's own checkout is not a worktree and the key refuses it.
    view.input("\u001b[A");
    view.input("X");
    await view.settle();
    expect(view.render()).toContain("the primary checkout is not a worktree");
  });

  it("renders branch, dirty, lease, activity, sessions and pending relocation details", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            displayName: "detailed",
            branch: "workspace/detailed",
            dirty: true,
            changes: { added: 12, removed: 3, ahead: 2, behind: 1 },
            lease: "held by session-other",
            pendingMove: "/tmp/next",
            sessionCount: 2,
            sessions: [sessionRow(), sessionRow({ id: "s-2", name: "second" })],
          }),
        ],
      }),
    });

    const rendered = view.render();
    expect(rendered).toMatch(/branch\s+workspace\/detailed/);
    // The facts that change a decision are stated as words, not as raw state codes or ids.
    // Each number carries its own role and a zero field is never printed.
    expect(rendered).toContain("+12");
    expect(rendered).toContain("-3");
    expect(rendered).toContain("↑2");
    expect(rendered).toContain("↓1");
    expect(rendered).not.toContain("uncommitted changes");
    expect(rendered).not.toContain("another session is writing here");
    expect(rendered).not.toContain("session-other");
    expect(rendered).toMatch(/Sessions\s+2/);
    expect(rendered).toContain("pending move: /tmp/next");
    expect(rendered).toMatch(/activity\s+/);
  });

  it("Enter on the conversation you are in does not reload it, and the legend does not offer it", async () => {
    const here = workspaceRow({
      id: "ws-here",
      displayName: "here",
      isCurrent: true,
      sessions: [
        sessionRow({ id: "s-now", name: "now", isCurrent: true }),
        sessionRow({ id: "s-old", name: "older" }),
      ],
    });
    const view = harness({
      data: managerData({ workspaces: [here], currentWorkspaceId: "ws-here" }),
    });

    view.input(KEY.tab);
    expect(view.render()).not.toContain("[enter] resume");
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toEqual([]);
    expect(view.closed()).toBe(false);
    expect(view.render()).toContain("nothing to resume");

    view.input(KEY.down);
    expect(view.render()).toContain("[enter] resume");
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("resumeSession:s-old");
  });
});
