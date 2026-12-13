import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { harness, managerData, sessionRow, workspaceRow } from "./helpers.ts";

const ACTIVE = workspaceRow({
  id: "ws-active",
  displayName: "identified-work",
  status: "active",
  provenance: "automatic",
  sessions: [sessionRow()],
  sessionCount: 1,
});
const PROVISIONAL = workspaceRow({
  id: "ws-provisional",
  displayName: "workspace-a82f",
  status: "provisional",
  provenance: "automatic",
});
const SUSPENDED = workspaceRow({
  id: "ws-suspended",
  displayName: "paused-work",
  status: "suspended",
  provenance: "automatic",
});
const MANUAL_UNNAMED = workspaceRow({
  id: "ws-manual",
  displayName: "workspace-9f11",
  status: "active",
  provenance: "manual",
  sessionCount: 0,
  sessions: [],
});

const THREE_STATE_DATA = managerData({
  workspaces: [ACTIVE, PROVISIONAL, SUSPENDED, MANUAL_UNNAMED],
});

describe("/workspace manager status filter", () => {
  it("opens on the Active filter with external worktrees hidden", () => {
    const view = harness({
      data: managerData({
        workspaces: [ACTIVE, PROVISIONAL, SUSPENDED],
        externals: [{ path: "/tmp/external", branch: "feature", detached: false }],
      }),
    });

    expect(view.state().filter).toBe("active");
    expect(view.state().showExternals).toBe(false);

    const rendered = view.render();
    expect(rendered).toContain("Workspaces · Active 1");
    expect(rendered).not.toContain("filter Active");
    expect(rendered).toContain(ACTIVE.displayName);
    expect(rendered).not.toContain(PROVISIONAL.displayName);
    expect(rendered).not.toContain(SUSPENDED.displayName);
    expect(rendered).not.toContain("/tmp/external");
  });

  it("cycles exactly Active -> Provisional -> Suspended -> Active, without All", () => {
    const view = harness({ data: THREE_STATE_DATA });
    const seen: string[] = [view.state().filter];

    for (let press = 0; press < 4; press += 1) {
      view.input("F");
      seen.push(view.state().filter);
    }

    expect(seen).toEqual(["active", "provisional", "suspended", "active", "provisional"]);
    const rendered = view.render();
    expect(rendered).not.toMatch(/\bAll\b/);
    expect(rendered).toContain("Workspaces · Provisional 1");
    expect(rendered).toContain(PROVISIONAL.displayName);
    expect(rendered).not.toContain(ACTIVE.displayName);
  });

  it("shows a manually created unnamed workspace as Active", () => {
    const view = harness({ data: managerData({ workspaces: [MANUAL_UNNAMED, PROVISIONAL] }) });

    const rendered = view.render();
    expect(rendered).toContain("Workspaces · Active 1");
    expect(rendered).toContain(MANUAL_UNNAMED.displayName);
    expect(rendered).not.toContain(PROVISIONAL.displayName);
  });

  it("lists managed workspaces without sessions", () => {
    const view = harness({ data: managerData({ workspaces: [MANUAL_UNNAMED] }) });
    const rendered = view.render();

    expect(rendered).toContain(MANUAL_UNNAMED.displayName);
    expect(rendered).toContain("(no conversations recorded for this workspace)");
  });

  it("pins the current workspace when the filter excludes it, without reclassifying it", () => {
    const view = harness({
      data: managerData({
        workspaces: [ACTIVE, PROVISIONAL],
        currentWorkspaceId: ACTIVE.id,
      }),
    });
    view.input("F"); // provisional

    const rendered = view.render();
    expect(rendered).toContain("pinned current workspace (outside the selected filter)");
    expect(rendered).toContain(ACTIVE.displayName);
    expect(rendered).toContain(PROVISIONAL.displayName);
    // The pinned row keeps its real status instead of being shown as provisional.
    const rows = rendered.split("\n");
    const header = rows.findIndex((line) => line.includes("pinned current workspace"));
    const pinnedLine = rows[header + 1];
    expect(pinnedLine).toContain(ACTIVE.displayName);
    expect(pinnedLine).toContain("●");
    expect(pinnedLine).not.toContain("◐");
  });

  it("does not pin the current workspace when the filter already matches it", () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE, PROVISIONAL], currentWorkspaceId: ACTIVE.id }),
    });

    const rendered = view.render();
    expect(rendered).not.toContain("pinned current workspace");
    expect(rendered).toContain(ACTIVE.displayName);
  });
});

describe("/workspace manager external worktrees", () => {
  const EXTERNAL = { path: "/tmp/external-sessionless", branch: "spike", detached: false };

  it("toggles unmanaged external worktrees independently of the status filter", () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE, PROVISIONAL], externals: [EXTERNAL] }),
    });

    view.input("A");
    let rendered = view.render();
    expect(view.state().showExternals).toBe(true);
    expect(view.state().filter).toBe("active");
    expect(rendered).toContain("Unmanaged external worktrees (1)");
    expect(rendered).toContain(EXTERNAL.path);
    expect(rendered).toContain("adoption required");

    // The external group survives a filter change and an independent toggle hides it again.
    view.input("F");
    rendered = view.render();
    expect(rendered).toContain(EXTERNAL.path);
    view.input("A");
    expect(view.state().showExternals).toBe(false);
    expect(view.render()).not.toContain(EXTERNAL.path);
  });

  it("never shows worker or verify child worktrees", () => {
    const view = harness({
      data: managerData({ workspaces: [ACTIVE], externals: [EXTERNAL] }),
    });
    view.input("A");

    const rendered = view.render();
    expect(rendered).not.toContain("[worker]");
    expect(rendered).not.toContain("[verify]");
  });

  it("explains when external worktrees could not be enumerated", () => {
    const view = harness({
      data: managerData({
        workspaces: [ACTIVE],
        externalStatus: "external worktrees are unavailable: git worktree list failed",
      }),
    });
    view.input("A");

    expect(view.render()).toContain("external worktrees are unavailable");
  });
});

describe("/workspace manager layout and empty states", () => {
  it("opens on the first status that has workspaces", () => {
    const view = harness({ data: managerData({ workspaces: [PROVISIONAL] }) });

    expect(view.state().filter).toBe("provisional");
  });

  it("shows an empty state when no workspace matches the filter", () => {
    const view = harness({
      data: managerData({ workspaces: [PROVISIONAL] }),
      initial: { filter: "active" },
    });
    const rendered = view.render();

    expect(rendered).toContain("no active workspaces");
    expect(rendered).toContain("F cycles the status filter");
  });

  it("shows an empty state when the registry has no workspaces at all", () => {
    const view = harness({ data: managerData() });
    expect(view.render()).toContain("no managed workspaces in this repository");
  });

  it("renders a single pane at narrow widths instead of overflowing", () => {
    const view = harness({ data: managerData({ workspaces: [ACTIVE] }) });
    const narrow = view.component.render(40);

    expect(narrow.join("\n")).toContain("narrow view");
    expect(narrow.join("\n")).toContain(ACTIVE.displayName);
    for (const line of narrow) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    }

    view.input("\t");
    const sessionsNarrow = view.component.render(40).join("\n");
    expect(sessionsNarrow).toContain("narrow view");
    expect(sessionsNarrow).toContain("Sessions");
  });

  it("keeps every wide line inside the available width", () => {
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({
            displayName: "a-very-long-workspace-name-that-would-overflow-any-column",
            path: "/tmp/very/long/path/that/keeps/going/and/going/workspace-a82f",
            sessions: [sessionRow({ name: "A very long conversation title that also overflows" })],
            sessionCount: 1,
          }),
        ],
      }),
    });
    for (const line of view.component.render(80)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    }
  });

  it("shows independent scroll indicators per pane", () => {
    const sessions = Array.from({ length: 12 }, (_, index) =>
      sessionRow({ id: `s-${index}`, name: `conversation ${index}` }),
    );
    const others = Array.from({ length: 20 }, (_, index) =>
      workspaceRow({
        id: `w-${index + 1}`,
        displayName: `workspace ${index + 1}`,
        sessions,
        sessionCount: 12,
      }),
    );
    const view = harness({
      data: managerData({
        workspaces: [
          workspaceRow({ id: "w-0", displayName: "workspace 0", sessions, sessionCount: 12 }),
          ...others,
        ],
      }),
      viewport: 4,
    });

    // Narrow rendering shows only the focused pane, so each offset is observable on its own.
    expect(view.render(50)).toContain("more below");
    expect(view.render(50)).not.toContain("more above");
    for (let press = 0; press < 18; press += 1) view.input("\u001b[B");
    expect(view.render(50)).toContain("more above");

    // The session pane keeps a fresh offset after switching panes.
    view.input("\t");
    const sessionsPane = view.render(50);
    expect(view.state().pane).toBe("sessions");
    expect(sessionsPane).toContain("more below");
    expect(sessionsPane).not.toContain("more above");
  });
});

describe("/workspace manager focus and action bar", () => {
  it("changes the action bar with focus", () => {
    const view = harness({ data: managerData({ workspaces: [ACTIVE] }) });

    const workspacesBar = view.render();
    expect(workspacesBar).toContain("N new");
    expect(workspacesBar).toContain("F filter");
    expect(workspacesBar).toContain("A externals");
    expect(workspacesBar).toContain("S suspend");
    expect(workspacesBar).toContain("Enter open");
    expect(workspacesBar).toContain("R rename");
    expect(workspacesBar).toContain("D archive");
    expect(workspacesBar).toContain("C cleanup");

    view.input("\t");
    expect(view.state().pane).toBe("sessions");
    const sessionsBar = view.render();
    expect(sessionsBar).toContain("N new conversation");
    expect(sessionsBar).toContain("Enter resume");
    expect(sessionsBar).toContain("R rename conversation");
    expect(sessionsBar).not.toContain("F filter");
    expect(sessionsBar).not.toContain("C cleanup");
  });

  it("marks the focused pane and the selected row", () => {
    const view = harness({
      data: managerData({
        workspaces: [ACTIVE, workspaceRow({ id: "ws-2", displayName: "second", status: "active" })],
      }),
    });

    const rendered = view.render();
    expect(rendered).toContain("Workspaces");
    expect(rendered).toContain(`▸ ● ${ACTIVE.displayName}`);
    expect(rendered).not.toContain("▸ ● second");
  });

  it("never mutates state on selection alone and leaves the manager open", async () => {
    const view = harness({
      data: managerData({
        workspaces: [ACTIVE, workspaceRow({ id: "ws-2", displayName: "second" })],
      }),
    });

    view.input("\u001b[B");
    view.input("\u001b[A");
    view.input("\t");
    view.input("\u001b[B");
    view.input("\t");
    await view.settle();

    expect(view.calls).toEqual([]);
    expect(view.closed()).toBe(false);
  });

  it("closes on Escape and reports a closed outcome", () => {
    const view = harness({ data: managerData({ workspaces: [ACTIVE] }) });
    view.input("\u001b");
    expect(view.closed()).toBe(true);
  });

  it("shows an unavailable manager instead of throwing", () => {
    const view = harness({
      data: managerData({ unavailable: "the registry could not be opened" }),
    });
    expect(view.render()).toContain("the registry could not be opened");
    view.input("N");
    expect(view.calls).toEqual([]);
  });
});
