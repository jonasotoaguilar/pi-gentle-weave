/**
 * The panel lists the session's project and its live workspaces; `H` reveals the paused, archived
 * and missing ones in the current scope instead of giving each its own tab (S7, S9). `A` widens
 * every list to every project, drawn as bordered sections.
 */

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

const _HIDDEN = ["mine-paused", "mine-old", "mine-lost"];
const _LIVE = ["mine-one", "mine-two"];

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
    // The loading line is in the panel body while the other projects are read.
    expect(view.render()).toContain("loading workspaces and worktrees…");
    await view.settle();

    expect(view.calls.filter((call) => call === "reload:all")).toHaveLength(1);
    expect(view.render()).toContain("other-project");
    expect(view.render()).not.toContain("loading workspaces");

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
});

describe("panel legend follows the selected row (S7)", () => {
  const legend = (view: ReturnType<typeof harness>) =>
    view.render().split("\n").slice(-4).join("\n");

  it("offers on a live workspace only what it can do, plus the few general keys", () => {
    const text = legend(harness({ data: data() }));
    for (const key of ["[enter] files", "[a] all projects"]) {
      expect(text).toContain(key);
    }
    // Conversations are started with /new, not from the panel.
    expect(text).not.toContain("[N]");
    for (const key of []) {
      expect(text).toContain(key);
    }
    // Suspend and archive left the panel: a worktree ends when its work is merged.
    expect(text).not.toContain("[s] suspend");
    expect(text).not.toContain("[d] archive");
    expect(text).toContain("[f] filter: active");
    expect(text).not.toContain("externals");
  });

  it("says what A does next: all projects, then this project only", async () => {
    const view = harness({ data: data() });
    expect(legend(view)).toContain("[a] all projects");
    view.input("a");
    await view.settle();
    expect(legend(view)).toContain("[a] this project");
  });

  it("stays short: at most eight key hints in the whole legend", () => {
    const text = legend(harness({ data: data() }));
    const hints = text.match(/\[[^\]]+\]\s[a-z]/g) ?? [];
    expect(hints.length).toBeLessThanOrEqual(8);
  });
});
