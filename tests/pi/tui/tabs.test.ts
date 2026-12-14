/**
 * The panel lists the session's project and its live workspaces; `H` reveals the paused, archived
 * and missing ones in the current scope instead of giving each its own tab (S7, S9). `A` widens
 * every list to every project, drawn as bordered sections.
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

const HIDDEN = ["mine-paused", "mine-old", "mine-lost"];
const LIVE = ["mine-one", "mine-two"];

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

  it("marks a folded project when one of its worktrees has a session open, and hides it opened", () => {
    const live = workspaceRow({
      id: "o1",
      displayName: "other-one",
      repositoryId: "repo-other",
      open: true,
    });
    const view = harness({
      data: data({ workspaces: [mine, live] }),
      initial: { allProjects: true },
    });
    // Folded: the circle sits right after the project name.
    expect(view.render()).toMatch(/▸ other-project ●\s/);
    // Opened: the project row no longer carries it; the worktree shows its own circle.
    view.input("\u001b[B");
    view.input("\r");
    const opened = view.render();
    expect(opened).not.toMatch(/▾ other-project ●/);
    expect(opened).toMatch(/● other-one/);
  });

  it("A fetches the other projects on demand, once, instead of loading them at open", async () => {
    const view = harness({ data: data(), reloadData: data() });

    view.input("a");
    expect(view.state().allProjects).toBe(true);
    // The loading line is on screen while the other projects are read.
    expect(view.render()).toContain("working…");
    await view.settle();

    expect(view.calls.filter((call) => call === "reload:all")).toHaveLength(1);
    expect(view.render()).toContain("other-project");
    expect(view.render()).not.toContain("working…");

    // Folding and reopening the all-projects view reuses what was loaded.
    view.input("a");
    view.input("a");
    await view.settle();
    expect(view.calls.filter((call) => call === "reload:all")).toHaveLength(1);
  });

  it("A folds every project and Enter opens the focused one", async () => {
    const view = harness({ data: data() });
    view.input("a");
    await view.settle();
    expect(view.state().allProjects).toBe(true);
    const folded = view.render();
    expect(folded).toContain("this-project");
    expect(folded).toContain("other-project");
    // Folded by default: a project is a row to open, not a list to scroll.
    expect(folded).not.toContain("elsewhere-one");

    view.input("\r");
    const opened = view.render();
    expect(opened).toContain("mine-one");
    expect(opened).not.toContain("elsewhere-one");

    view.input("\r");
    expect(view.render()).not.toContain("mine-one");

    view.input("a");
    expect(view.state().allProjects).toBe(false);
    expect(view.render()).not.toContain("elsewhere-one");
  });

  it("heads each project with one section row and indents its workspaces, with no nested box", () => {
    const view = harness({
      data: data(),
      initial: { allProjects: true, expandedProjects: ["repo-cur", "repo-other"] },
    });
    const lines = view.render(100).split("\n");
    const headers = lines.filter((line) => /▾\s+(this-project|other-project)/.test(line));
    expect(headers).toHaveLength(2);
    expect(lines.findIndex((line) => line.includes("this-project"))).toBeLessThan(
      lines.findIndex((line) => line.includes("other-project")),
    );
    // The floor rule: a side panel is sections with a one-row header, never boxes inside boxes.
    expect(lines.filter((line) => /╭─ (this-project|other-project)/.test(line))).toHaveLength(0);
    // The frame's own bottom edge starts at column 0; a nested box would be inset.
    expect(lines.filter((line) => /\s╰─+╯/.test(line))).toHaveLength(0);
  });

  it("never lists a project that has nothing in the open list", async () => {
    const view = harness({ data: data({ workspaces: [mine, foreignPaused] }) });
    view.input("a");
    await view.settle();
    view.input("H");
    expect(view.render()).not.toContain("this-project");
  });
});

describe("hidden workspaces (S7)", () => {
  it("opens on the live list and keeps suspended, archived and missing workspaces out of it", () => {
    const view = harness({ data: data() });
    expect(view.state().showInactive).toBe(false);
    const rendered = view.render();
    for (const name of LIVE) expect(rendered).toContain(name);
    for (const name of HIDDEN) expect(rendered).not.toContain(name);
  });

  it("H shows the suspended, archived and missing workspaces together in the current scope", () => {
    const view = harness({ data: data() });
    view.input("H");
    expect(view.state().showInactive).toBe(true);
    const rendered = view.render();
    for (const name of HIDDEN) expect(rendered).toContain(name);
    for (const name of LIVE) expect(rendered).not.toContain(name);
    expect(rendered).not.toContain("elsewhere-paused");
  });

  it("H again returns to the live list", () => {
    const view = harness({ data: data() });
    view.input("H");
    view.input("H");
    expect(view.state().showInactive).toBe(false);
    const rendered = view.render();
    expect(rendered).toContain("mine-one");
    expect(rendered).not.toContain("mine-paused");
  });

  it("the header states the scope and both counts, and how to get back", () => {
    const live = harness({ data: data() }).render();
    expect(live).toContain("✦ this-project · 2 active · H 3 hidden");
    expect(live).toContain("esc close");
    expect(live).not.toContain("H back to active");

    const hidden = harness({ data: data(), initial: { showInactive: true } }).render();
    expect(hidden).toContain("✦ this-project · 2 active · H 3 hidden · H back to active");
  });

  it("says no hidden count when nothing is hidden", () => {
    const rendered = harness({ data: data({ workspaces: [mine, mineToo] }) }).render();
    expect(rendered).toContain("✦ this-project · 2 active");
    expect(rendered).not.toContain("hidden");
  });

  it("never leaks a hidden row into the live list", () => {
    const rendered = harness({ data: data() }).render();
    for (const status of ["[suspended]", "[archived]", "[missing]"]) {
      expect(rendered).not.toContain(status);
    }
  });

  it("A keeps hidden mode and changes which project's hidden rows appear", async () => {
    const view = harness({ data: data(), initial: { showInactive: true } });
    expect(view.state().allProjects).toBe(false);
    const mineOnly = view.render();
    expect(mineOnly).toContain("mine-paused");
    expect(mineOnly).toContain("mine-old");
    expect(mineOnly).toContain("mine-lost");
    expect(mineOnly).not.toContain("elsewhere-paused");

    view.input("a");
    await view.settle();
    expect(view.state().showInactive).toBe(true);
    expect(view.state().allProjects).toBe(true);
    // Open this-project, walk past its three hidden rows to the other header, open that one too.
    view.input("\r");
    for (let step = 0; step < 4; step += 1) view.input("\u001b[B");
    view.input("\r");
    const wide = view.render();
    expect(wide).toContain("mine-paused");
    expect(wide).toContain("mine-old");
    expect(wide).toContain("elsewhere-paused");
    expect(wide).toContain("✦ all projects · 3 active · H 4 hidden · H back to active");

    view.input("a");
    expect(view.state().showInactive).toBe(true);
    expect(view.render()).not.toContain("elsewhere-paused");
    expect(view.render()).toContain("mine-paused");
  });

  it("the arrow keys no longer change the list; H does", () => {
    const view = harness({ data: data() });
    view.input("\x1b[C");
    view.input("\x1b[D");
    expect(view.state().showInactive).toBe(false);
    expect(view.render()).not.toContain("mine-paused");
    view.input("H");
    expect(view.state().showInactive).toBe(true);
  });

  it("keeps the whole frame inside the width on both lists", () => {
    for (const showInactive of [false, true]) {
      for (const line of harness({ data: data(), initial: { showInactive, allProjects: true } })
        .render(84)
        .split("\n")) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(84);
      }
    }
  });
});

describe("panel legend follows the selected row (S7)", () => {
  const legend = (view: ReturnType<typeof harness>) =>
    view.render().split("\n").slice(-4).join("\n");

  it("offers on a live workspace only what it can do, plus the few general keys", () => {
    const text = legend(harness({ data: data() }));
    for (const key of ["[Enter] open", "[A] all projects"]) {
      expect(text).toContain(key);
    }
    // Conversations are started with /new, not from the panel.
    expect(text).not.toContain("[N]");
    for (const key of []) {
      expect(text).toContain(key);
    }
    // Suspend and archive left the panel: a worktree ends when its work is merged.
    expect(text).not.toContain("[S] suspend");
    expect(text).not.toContain("[D] archive");
    expect(text).not.toContain("F filter");
    expect(text).not.toContain("externals");
  });

  it("offers no lifecycle key on a suspended workspace either", () => {
    const text = legend(harness({ data: data(), initial: { showInactive: true } }));
    expect(text).not.toContain("[S]");
    expect(text).not.toContain("[D]");
  });

  it("offers only restore on an archived or missing row", () => {
    // The suspended row comes first in the hidden list; the archived row follows it.
    const view = harness({ data: data(), initial: { showInactive: true } });
    view.input("\x1b[B");
    const text = legend(view);
    expect(text).toContain("[Enter] restore");
    for (const key of ["[S]", "[D]", "[R]"]) expect(text).not.toContain(key);
  });

  it("says what A does next: all projects, then this project only", () => {
    const view = harness({ data: data() });
    expect(legend(view)).toContain("[A] all projects");
    view.input("a");
    expect(legend(view)).toContain("[A] this project");
  });

  it("stays short: at most eight key hints in the whole legend", () => {
    for (const showInactive of [false, true]) {
      const text = legend(harness({ data: data(), initial: { showInactive } }));
      const hints = text.match(/\[[^\]]+\]\s[a-z]/g) ?? [];
      expect(hints.length).toBeLessThanOrEqual(8);
    }
  });
});
