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

const UNAVAILABLE_PI =
  "resuming a conversation needs Pi's native session switch, which this build does not provide";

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

    // The legend keeps naming Tab only: the arrows are an accelerator, not a new fact to learn.
    expect(view.render()).not.toContain("[←]");
    expect(view.render()).not.toContain("[→]");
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

  it("Enter on the primary checkout row reads its conversations instead of mutating them", async () => {
    const view = harness({ data: managerData({ workspaces: [PRIMARY, WORKSPACE] }) });

    // Nothing about the checkout can be renamed, suspended or archived: the keys say so and act not.
    for (const key of ["R", "S", "D"]) {
      view.input(key);
      await view.settle();
      expect(view.render()).toContain("the primary checkout is not a managed worktree");
    }
    expect(view.calls).toEqual([]);

    view.input(KEY.enter);
    expect(view.state().pane).toBe("sessions");
    expect(view.render()).toContain("before the plugin");
  });

  it("N opens one name prompt, creates the workspace and closes the panel to switch into it", async () => {
    const view = harness({ data: managerData({ workspaces: [WORKSPACE] }) });

    view.input("N");
    expect(view.render()).toContain("New workspace name");

    for (const char of "spike") view.input(char);
    view.input(KEY.enter);
    await view.settle();

    expect(view.calls).toEqual(["createWorkspace:spike:"]);
    expect(view.closed()).toBe(true);
  });

  it("N with an empty name creates an unnamed workspace and Escape cancels", async () => {
    const view = harness({ data: managerData({ workspaces: [WORKSPACE] }) });

    view.input("N");
    view.input(KEY.escape);
    expect(view.calls).toEqual([]);
    expect(view.closed()).toBe(false);

    view.input("N");
    for (const char of "aim") view.input(char);
    view.input(KEY.backspace);
    view.input("n");
    view.input(KEY.enter);
    await view.settle();

    expect(view.calls[0]).toBe("createWorkspace:ain:");
  });

  it("S confirms before suspending or reactivating", async () => {
    const view = harness({ data: managerData({ workspaces: [WORKSPACE] }) });

    view.input("S");
    expect(view.render()).toContain("Suspend workspace identified-work");
    expect(view.calls).toEqual([]);

    view.input("n");
    expect(view.calls).toEqual([]);

    view.input("S");
    view.input("y");
    await view.settle();
    expect(view.calls).toContain("suspendOrResume:ws-1");
  });

  it("R renames the selected workspace after an inline prompt", async () => {
    const view = harness({ data: managerData({ workspaces: [WORKSPACE] }) });

    view.input("R");
    expect(view.render()).toContain("Rename workspace");
    for (const char of "renamed") view.input(char);
    view.input(KEY.enter);
    await view.settle();

    expect(view.calls).toContain("rename:ws-1:renamed");
  });

  it("D requires explicit confirmation before archiving", async () => {
    const view = harness({ data: managerData({ workspaces: [WORKSPACE] }) });

    view.input("D");
    expect(view.render()).toContain("Archive workspace");
    expect(view.calls).toEqual([]);

    view.input("y");
    await view.settle();
    expect(view.calls).toContain("archive:ws-1");
  });

  it("Enter on a workspace row moves the focus to its sessions, even when it has just one", async () => {
    const target = workspaceRow({
      id: "ws-2",
      displayName: "target",
      status: "active",
      sessions: [sessionRow({ id: "only-one", name: "The only conversation" })],
      sessionCount: 1,
    });
    const view = harness({ data: managerData({ workspaces: [WORKSPACE, target] }) });

    view.input(KEY.down);
    view.input(KEY.enter);
    await view.settle();

    expect(view.state().pane).toBe("sessions");
    expect(view.render()).toContain("The only conversation");
    // Nothing was resumed and nothing was switched: the conversation choice is the next Enter.
    expect(view.calls).toEqual([]);
    expect(view.closed()).toBe(false);
  });

  it("C asks for a cleanup scope, previews, then confirms before executing", async () => {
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
    await view.settle();

    expect(view.calls).toContain("previewCleanup:global");
    expect(view.render()).toContain("eligible=1 protected=0");
    expect(view.calls.some((call) => call.startsWith("executeCleanup:"))).toBe(false);

    view.input("y");
    await view.settle();
    expect(view.calls).toContain("executeCleanup:global:token");
    expect(view.render()).toContain("removed=1");
  });

  it("keeps session-pane actions readable when the Pi API is unavailable", async () => {
    const view = harness({
      data: managerData({
        workspaces: [WORKSPACE],
        sessionId: "s-1",
      }),
      actionResults: {
        resumeSession: { ok: false, message: UNAVAILABLE_PI },
        newConversation: { ok: false, message: UNAVAILABLE_PI },
        renameSession: { ok: false, message: UNAVAILABLE_PI },
      },
    });

    view.input(KEY.tab);
    view.input("N");
    await view.settle();
    expect(view.calls).toContain("newConversation:ws-1");
    expect(view.render()).toContain(UNAVAILABLE_PI);

    view.input("R");
    for (const char of "renamed") view.input(char);
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("renameSession:s-1:renamed");

    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("resumeSession:s-1");
    expect(view.render()).toContain(UNAVAILABLE_PI);
  });

  it("shows recoverable errors instead of throwing and keeps the manager open", async () => {
    const view = harness({
      data: managerData({ workspaces: [WORKSPACE] }),
      actionResults: {
        suspendOrResume: { ok: false, message: "workspace ws-1 is leased by another session" },
      },
    });

    view.input("S");
    view.input("y");
    await view.settle();

    expect(view.render()).toContain("leased by another session");
    expect(view.closed()).toBe(false);
    expect(view.calls).toContain("suspendOrResume:ws-1");
  });

  it("hides archived rows until H and offers only restore on them", async () => {
    const archived = workspaceRow({
      id: "ws-old",
      displayName: "archived-work",
      status: "archived",
      provenance: "automatic",
    });
    const view = harness({
      data: managerData({ workspaces: [WORKSPACE, archived] }),
    });

    expect(view.render()).not.toContain("archived-work");
    view.input("H");
    expect(view.render()).toContain("[Enter] restore");

    view.input("S");
    await view.settle();
    expect(view.calls.filter((call) => call.startsWith("suspendOrResume"))).toEqual([]);

    view.input("D");
    await view.settle();
    expect(view.calls.filter((call) => call.startsWith("archive"))).toEqual([]);

    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("restoreWorkspace:ws-old");
    expect(view.calls).toContain("reload");
  });

  it("confirms before a restore that recreates a missing directory", async () => {
    const archived = workspaceRow({
      id: "ws-gone",
      displayName: "removed-work",
      status: "archived",
      provenance: "automatic",
      branch: "workspace/gone",
      directoryExists: false,
    });
    const view = harness({ data: managerData({ workspaces: [archived] }) });

    view.input("H");
    view.input(KEY.enter);
    expect(view.render()).toContain("Restore workspace removed-work");
    expect(view.render()).toContain("nothing is deleted");
    expect(view.calls).toEqual([]);

    view.input("y");
    await view.settle();
    expect(view.calls).toContain("restoreWorkspace:ws-gone");
    expect(view.calls).toContain("reload");
  });

  it("restores an archived row whose directory is intact without a confirmation", async () => {
    const archived = workspaceRow({
      id: "ws-intact",
      displayName: "intact-work",
      status: "archived",
      provenance: "automatic",
      directoryExists: true,
    });
    const view = harness({ data: managerData({ workspaces: [archived] }) });

    view.input("H");
    view.input(KEY.enter);
    await view.settle();

    expect(view.calls).toContain("restoreWorkspace:ws-intact");
    expect(view.calls).toContain("reload");
    expect(view.render()).not.toContain("Restore workspace intact-work?");
  });

  it("renders branch, dirty, lease, activity, sessions and pending relocation details", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            displayName: "detailed",
            branch: "workspace/detailed",
            dirty: true,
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
    expect(rendered).toContain("dirty");
    expect(rendered).toMatch(/lease\s+held by session-other/);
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
    expect(view.render()).not.toContain("[Enter] resume");
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toEqual([]);
    expect(view.closed()).toBe(false);
    expect(view.render()).toContain("nothing to resume");

    view.input(KEY.down);
    expect(view.render()).toContain("[Enter] resume");
    view.input(KEY.enter);
    await view.settle();
    expect(view.calls).toContain("resumeSession:s-old");
  });
});
