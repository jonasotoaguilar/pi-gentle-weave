import { describe, expect, it } from "vitest";
import { harness, managerData, workspaceRow } from "./helpers.ts";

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
    expect(rendered).toContain("[Enter] inspect");
    expect(rendered).toContain("[I] integrate");
    expect(rendered).toContain("[X] discard");
    view.input("\r");
    await view.settle();
    expect(view.calls).toContain("inspectCandidate:pi-1:/tmp/.workers/99da");
    expect(view.closed()).toBe(true);
  });

  it("I and X ask before integrating or discarding the selected candidate", async () => {
    const integrate = harness({
      data: withPending(),
      actionResults: {
        inspectIntegration: { ok: true, message: "Retained pending: 2 changed files." },
      },
    });
    integrate.input("\t");
    integrate.input("\u001b[B");
    integrate.input("I");
    await integrate.settle();
    expect(integrate.render()).toContain("Integrate this candidate");
    expect(integrate.calls.some((call) => call.startsWith("integrateIntegration"))).toBe(false);
    integrate.input("\r");
    await integrate.settle();
    expect(integrate.calls).toContain("integrateIntegration:pi-1");

    const discard = harness({
      data: withPending(),
      actionResults: {
        inspectIntegration: { ok: true, message: "Retained pending: 2 changed files." },
      },
    });
    discard.input("\t");
    discard.input("\u001b[B");
    discard.input("X");
    await discard.settle();
    expect(discard.render()).toContain("Discard this candidate");
    discard.input("\r");
    await discard.settle();
    expect(discard.calls).toContain("discardIntegration:pi-1");
  });
});
