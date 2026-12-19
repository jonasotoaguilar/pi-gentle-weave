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

describe("/workspace manager list", () => {
  it("shows a manually created unnamed workspace in the live list", () => {
    const view = harness({ data: managerData({ workspaces: [MANUAL_UNNAMED] }) });

    const rendered = view.render();
    expect(rendered).toContain("1 in progress");
    expect(rendered).not.toContain("0 finished");
    expect(rendered).toContain(MANUAL_UNNAMED.displayName);
  });

  it("lists managed workspaces without sessions", () => {
    const view = harness({ data: managerData({ workspaces: [MANUAL_UNNAMED] }) });
    const rendered = view.render();

    expect(rendered).toContain(MANUAL_UNNAMED.displayName);
    expect(rendered).toContain("none yet");
  });

  it("keeps suspended workspaces out of the live list", () => {
    const rendered = harness({ data: managerData({ workspaces: [ACTIVE, SUSPENDED] }) }).render();
    expect(rendered).toContain(ACTIVE.displayName);
    expect(rendered).not.toContain(SUSPENDED.displayName);
  });
});

describe("/workspace manager layout and empty states", () => {
  it("shows an empty state when the registry has no workspaces at all", () => {
    const view = harness({ data: managerData() });
    const rendered = view.render();
    expect(rendered).toContain("no workspaces");
    expect(rendered).not.toContain("no active workspaces");
  });

  it("renders a single pane at narrow widths instead of overflowing", () => {
    const view = harness({ data: managerData({ workspaces: [ACTIVE] }) });
    const narrow = view.component.render(40);

    expect(narrow.join("\n")).toContain(ACTIVE.displayName);
    for (const line of narrow) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    }

    view.input("\t");
    const sessionsNarrow = view.component.render(40).join("\n");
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
  it("separates the two columns with a thin vertical rule", () => {
    const rendered = harness({ data: managerData({ workspaces: [ACTIVE] }) }).render();
    // A body row carries the divider between the rail and the detail.
    expect(rendered).toMatch(/│.* │ .*│/);
    // The project's checkout caption is gone: the row is already called primary checkout.
    expect(rendered).not.toContain("work here is not isolated");
  });

  it("changes the legend with focus", () => {
    const view = harness({ data: managerData({ workspaces: [ACTIVE] }) });

    const workspacesBar = view.render();
    for (const hint of ["[enter] files", "[c] cleanup"]) {
      expect(workspacesBar).toContain(hint);
    }

    view.input("\t");
    expect(view.state().pane).toBe("sessions");
    const sessionsBar = view.render();
    expect(sessionsBar).not.toContain("[n] new");
    expect(sessionsBar).toContain("[enter] resume");
    expect(sessionsBar).toContain("[x] delete");
    expect(sessionsBar).not.toContain("[c] cleanup");
    expect(sessionsBar).not.toContain("[↑↓]");
    expect(sessionsBar).not.toContain("move");
  });

  it("marks the focused pane and the selected row", () => {
    const view = harness({
      data: managerData({
        workspaces: [ACTIVE, workspaceRow({ id: "ws-2", displayName: "second", status: "active" })],
      }),
    });

    const rendered = view.render();
    expect(rendered).toContain("Workspaces");
    // ACTIVE is the current row, marked by the accent and never by a word in its name.
    expect(rendered).toContain(`▸ ○ ${ACTIVE.displayName}`);
    expect(rendered).not.toContain("· current");
    expect(rendered).not.toContain("▸ ○ second");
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
