/**
 * The panel lists the session's project only and keeps the rarely needed workspaces behind tabs
 * (S9, S10). `A` widens the list to every project, drawn as bordered sections.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { harness, managerData, workspaceRow } from "./helpers.ts";

const mine = workspaceRow({ id: "m1", displayName: "mine-one", repositoryId: "repo-cur" });
const mineToo = workspaceRow({ id: "m2", displayName: "mine-two", repositoryId: "repo-cur" });
const paused = workspaceRow({
  id: "m3",
  displayName: "mine-paused",
  repositoryId: "repo-cur",
  status: "suspended",
});
const old = workspaceRow({
  id: "m4",
  displayName: "mine-old",
  repositoryId: "repo-cur",
  status: "archived",
});
const lost = workspaceRow({
  id: "m5",
  displayName: "mine-lost",
  repositoryId: "repo-cur",
  status: "missing",
});
const foreign = workspaceRow({
  id: "o1",
  displayName: "elsewhere-one",
  repositoryId: "repo-other",
});
const foreignPaused = workspaceRow({
  id: "o2",
  displayName: "elsewhere-paused",
  repositoryId: "repo-other",
  status: "suspended",
});

function data(overrides: Parameters<typeof managerData>[0] = {}) {
  return managerData({
    repositoryId: "repo-cur",
    currentWorkspaceId: "m1",
    projects: [
      { id: "repo-cur", name: "this-project", isCurrent: true, workspaceCount: 5 },
      { id: "repo-other", name: "other-project", isCurrent: false, workspaceCount: 2 },
    ],
    workspaces: [mine, mineToo, paused, old, lost, foreign, foreignPaused],
    ...overrides,
  });
}

describe("panel scope (S9)", () => {
  it("lists only the workspaces of the session's project", () => {
    const rendered = harness({ data: data() }).render();
    expect(rendered).toContain("mine-one");
    expect(rendered).toContain("mine-two");
    expect(rendered).not.toContain("elsewhere-one");
    expect(rendered).not.toContain("other-project");
  });

  it("A widens the list to every project as sections and A again narrows it", () => {
    const view = harness({ data: data() });
    view.input("a");
    expect(view.state().allProjects).toBe(true);
    const wide = view.render();
    expect(wide).toContain("this-project");
    expect(wide).toContain("other-project");
    expect(wide).toContain("elsewhere-one");
    view.input("a");
    expect(view.state().allProjects).toBe(false);
    expect(view.render()).not.toContain("elsewhere-one");
  });

  it("draws each project section as a card with its own border and the project's current row first", () => {
    const view = harness({ data: data(), initial: { allProjects: true } });
    const lines = view.render(100).split("\n");
    const tops = lines.filter((line) => /│\s+╭─ (this-project|other-project)/.test(line));
    expect(tops).toHaveLength(2);
    expect(lines.findIndex((line) => line.includes("this-project"))).toBeLessThan(
      lines.findIndex((line) => line.includes("other-project")),
    );
    // The card edge sits inside the panel frame, so it is the `╰──╯` that does not start the line.
    expect(lines.filter((line) => /│\s+╰─+╯/.test(line))).toHaveLength(2);
  });

  it("never lists a project that has nothing on the open tab", () => {
    const view = harness({ data: data({ workspaces: [mine, foreignPaused] }) });
    view.input("a");
    expect(view.render()).not.toContain("other-project");
  });
});

describe("panel tabs (S10)", () => {
  it("opens on Active and keeps suspended, archived and missing workspaces out of it", () => {
    const view = harness({ data: data() });
    expect(view.state().tab).toBe("active");
    const rendered = view.render();
    expect(rendered).not.toContain("mine-paused");
    expect(rendered).not.toContain("mine-old");
    expect(rendered).not.toContain("mine-lost");
    expect(rendered).not.toContain("Archived / missing");
  });

  it("names a tab only when it has something to show, with its count", () => {
    const rendered = harness({ data: data() }).render();
    expect(rendered).toContain("Active 2");
    expect(rendered).toContain("Suspended 1");
    expect(rendered).toContain("Archived 2");
    const bare = harness({ data: data({ workspaces: [mine] }) }).render();
    expect(bare).not.toContain("Suspended");
    expect(bare).not.toContain("Archived");
  });

  it("moves between tabs with the arrow keys and wraps neither way", () => {
    const view = harness({ data: data() });
    view.input("\x1b[C");
    expect(view.state().tab).toBe("suspended");
    expect(view.render()).toContain("mine-paused");
    expect(view.render()).not.toContain("mine-one");
    view.input("\x1b[C");
    expect(view.state().tab).toBe("archived");
    view.input("\x1b[C");
    expect(view.state().tab).toBe("archived");
    view.input("\x1b[D");
    view.input("\x1b[D");
    view.input("\x1b[D");
    expect(view.state().tab).toBe("active");
  });

  it("shows archived and missing workspaces together on their own tab", () => {
    const view = harness({ data: data(), initial: { tab: "archived" } });
    const rendered = view.render();
    expect(rendered).toContain("mine-old");
    expect(rendered).toContain("mine-lost");
    expect(rendered).not.toContain("mine-one");
  });

  it("the tab follows the scope: all projects on Suspended shows each project's suspended ones", () => {
    const view = harness({ data: data(), initial: { tab: "suspended", allProjects: true } });
    const rendered = view.render();
    expect(rendered).toContain("mine-paused");
    expect(rendered).toContain("elsewhere-paused");
    expect(rendered).not.toContain("elsewhere-one");
  });

  it("puts unmanaged external worktrees on a tab that exists only when there are some", () => {
    expect(harness({ data: data() }).render()).not.toContain("External");
    const view = harness({
      data: data({ externals: [{ path: "/tmp/ext", branch: "feature", detached: false }] }),
    });
    expect(view.render()).toContain("External 1");
    expect(view.render()).not.toContain("/tmp/ext");
    view.input("\x1b[C");
    view.input("\x1b[C");
    view.input("\x1b[C");
    expect(view.state().tab).toBe("external");
    expect(view.render()).toContain("/tmp/ext");
  });

  it("keeps the whole frame inside the width on every tab", () => {
    const view = harness({ data: data(), initial: { allProjects: true } });
    for (const tab of ["active", "suspended", "archived"] as const) {
      view.component.state();
      const lines = harness({ data: data(), initial: { tab, allProjects: true } })
        .render(84)
        .split("\n");
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(84);
    }
  });
});

describe("panel legend follows focus (S11)", () => {
  const legend = (view: ReturnType<typeof harness>) =>
    view.render().split("\n").slice(-4).join("\n");

  it("offers on a live workspace only what it can do, plus the few general keys", () => {
    const text = legend(harness({ data: data() }));
    for (const key of ["Enter open", "S suspend", "D archive", "N new", "A all projects"]) {
      expect(text).toContain(key);
    }
    expect(text).not.toContain("F filter");
    expect(text).not.toContain("externals");
  });

  it("offers activate, not suspend, on a suspended workspace", () => {
    const text = legend(harness({ data: data(), initial: { tab: "suspended" } }));
    expect(text).toContain("S activate");
    expect(text).not.toContain("S suspend");
  });

  it("offers only restore on an archived workspace", () => {
    const text = legend(harness({ data: data(), initial: { tab: "archived" } }));
    expect(text).toContain("Enter restore");
    for (const key of ["S suspend", "D archive", "R rename"]) expect(text).not.toContain(key);
  });

  it("says what A does next: all projects, then this project only", () => {
    const view = harness({ data: data() });
    expect(legend(view)).toContain("A all projects");
    view.input("a");
    expect(legend(view)).toContain("A this project");
  });

  it("stays short: at most eight key hints in the whole legend", () => {
    for (const tab of ["active", "suspended", "archived"] as const) {
      const text = legend(harness({ data: data(), initial: { tab } }));
      const hints = text.match(/(^|\s)(Enter|Esc|Tab|[A-Z]|\/|←→)\s[a-z]/g) ?? [];
      expect(hints.length).toBeLessThanOrEqual(8);
    }
  });
});
