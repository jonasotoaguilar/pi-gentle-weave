import { describe, expect, it } from "vitest";
import { harness, managerData, sessionRow, workspaceRow } from "./helpers.ts";

const WORKSPACE = workspaceRow({
  id: "ws-parent",
  displayName: "parent-work",
  status: "active",
  provenance: "manual",
});

const PENDING = {
  id: "pi-1",
  status: "pending",
  role: "worker",
  parentWorkspaceId: "ws-parent",
  workspaceName: "parent-work",
  childPath: "/tmp/.workers/99da",
} as const;

function withPending() {
  return managerData({ workspaces: [WORKSPACE], integrations: [PENDING] });
}

describe("candidates are a sublist of their workspace detail", () => {
  it("lists each candidate under Sessions without the worker label or a flat block", () => {
    const view = harness({ data: withPending() });
    const rendered = view.render();
    expect(rendered).toContain("Sessions");
    expect(rendered).toContain("candidates");
    expect(rendered).toContain("candidate 99da");
    expect(rendered.indexOf("Sessions")).toBeLessThan(rendered.indexOf("candidates"));
    expect(rendered).not.toContain("Pending integrations");
    expect(rendered).not.toContain("· worker");
  });

  it("hides the candidates subtitle when the workspace has none", () => {
    const view = harness({ data: managerData({ workspaces: [WORKSPACE] }) });
    expect(view.render()).not.toContain("candidates");
    expect(view.render()).toContain("Sessions");
  });

  it("Enter inspects the candidate worktree in /files without a confirmation", async () => {
    const view = harness({ data: withPending() });
    view.input("\t");
    view.input("\u001b[B");
    const rendered = view.render();
    expect(rendered).toContain("[enter] inspect");
    expect(rendered).toContain("[i] integrate");
    expect(rendered).toContain("[x] discard");
    view.input("\r");
    await view.settle();
    expect(view.calls).toContain("inspectCandidate:pi-1:/tmp/.workers/99da");
    expect(view.closed()).toBe(true);
  });

  it("I and X ask before integrating or discarding the selected candidate", async () => {
    const integrate = harness({ data: withPending() });
    integrate.input("\t");
    integrate.input("\u001b[B");
    integrate.input("I");
    await integrate.settle();
    const integrateConfirm = integrate.render();
    expect(integrateConfirm).toContain("Integrate candidate 99da?");
    expect(integrateConfirm).not.toContain("changed files");
    expect(integrate.calls.some((call) => call.startsWith("integrateIntegration"))).toBe(false);
    integrate.input("\r");
    await integrate.settle();
    expect(integrate.calls).toContain("integrateIntegration:pi-1");

    const discard = harness({ data: withPending() });
    discard.input("\t");
    discard.input("\u001b[B");
    discard.input("X");
    await discard.settle();
    expect(discard.render()).toContain("Discard candidate 99da?");
    discard.input("\r");
    await discard.settle();
    expect(discard.calls).toContain("discardIntegration:pi-1");
  });

  it("uses the recorded task label as the candidate name and hides worker noise", () => {
    const view = harness({
      data: managerData({
        workspaces: [WORKSPACE],
        integrations: [{ ...PENDING, taskLabel: "Probe refactor" }],
      }),
      initial: { candidateIndex: 0 },
    });
    const rendered = view.render();
    expect(rendered).toContain("Probe refactor");
    expect(rendered).not.toContain("· worker");
  });

  it("switches between Sessions and candidates with Tab or the left/right arrows", () => {
    const withBoth = workspaceRow({
      id: "ws-parent",
      displayName: "parent-work",
      sessions: [sessionRow({ id: "s-1", name: "first conversation" })],
    });
    const view = harness({
      data: managerData({ workspaces: [withBoth], integrations: [PENDING] }),
    });
    const tabs = view.render();
    expect(tabs).toContain("Sessions (1)");
    expect(tabs).toContain("candidates (1)");
    expect(tabs).toContain("first conversation");
    expect(tabs).not.toContain("candidate 99da");

    view.input("\t");
    const focused = view.render();
    expect(focused).toContain("[⇄] altern");
    expect(focused).not.toContain("altern candidates");
    expect(focused.indexOf("[⇄] altern")).toBeLessThan(focused.indexOf("[↑↓]"));
    expect(focused).toContain("first conversation");

    view.input("\t");
    const candidates = view.render();
    expect(candidates).toContain("[⇄] altern");
    expect(candidates).not.toContain("altern sessions");
    expect(candidates.indexOf("[⇄] altern")).toBeLessThan(candidates.indexOf("[↑↓]"));
    expect(candidates).toContain("candidate 99da");
    expect(candidates).not.toContain("first conversation");

    // The left/right arrows walk the same focus path as Tab, including the two tabs.
    view.input("\u001b[D");
    expect(view.state().candidateIndex).toBeNull();
    view.input("\u001b[C");
    expect(view.state().candidateIndex).toBe(0);
    view.input("\u001b[D");
    expect(view.state().candidateIndex).toBeNull();
    view.input("\u001b[D");
    expect(view.state().pane).toBe("workspaces");
    view.input("\u001b[C");
    expect(view.state().pane).toBe("sessions");
    view.input("\u001b[C");
    expect(view.state().candidateIndex).toBe(0);
  });

  it("uses the full available list height for candidates without a five-row cap", () => {
    const many = Array.from({ length: 7 }, (_, index) => ({
      ...PENDING,
      id: `pi-${index + 1}`,
      taskLabel: `Task ${index + 1}`,
      childPath: `/tmp/.workers/c${index + 1}`,
    }));
    const view = harness({
      data: managerData({ workspaces: [WORKSPACE], integrations: many }),
      initial: { candidateIndex: 0 },
    });
    const rendered = view.render();
    expect(rendered).toContain("Task 1");
    expect(rendered).toContain("Task 7");
  });

  it("keeps the selected candidate visible after scrolling a long list", async () => {
    const many = Array.from({ length: 26 }, (_, index) => ({
      ...PENDING,
      id: `pi-${index + 1}`,
      taskLabel: `Task ${index + 1}`,
      childPath: `/tmp/.workers/c${index + 1}`,
    }));
    const view = harness({
      data: managerData({ workspaces: [WORKSPACE], integrations: many }),
      initial: { candidateIndex: 0 },
    });
    view.input("\t");
    for (let step = 0; step < 25; step += 1) view.input("\u001b[B");
    const rendered = view.render();
    expect(view.state().candidateIndex).toBe(25);
    expect(rendered).toContain("Task 26");
    view.input("\r");
    await view.settle();
    expect(view.calls).toContain("inspectCandidate:pi-26:/tmp/.workers/c26");
  });
});
