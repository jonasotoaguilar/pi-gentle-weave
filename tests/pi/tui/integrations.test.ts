import { describe, expect, it } from "vitest";
import { harness, managerData, workspaceRow } from "./helpers.ts";

const KEY = {
  down: "\u001b[B",
} as const;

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
  workspaceName: "parent-work",
  childPath: "/tmp/child-work",
} as const;

function withPending() {
  return managerData({ workspaces: [WORKSPACE], integrations: [PENDING] });
}

describe("/workspace pending integrations group", () => {
  it("lists a retained result whatever the status filter, and selection alone touches nothing", async () => {
    const view = harness({ data: withPending() });

    expect(view.render()).toContain("Pending integrations (1)");
    expect(view.render()).toContain("parent-work · worker · pending");

    view.input(KEY.down);
    await view.settle();
    expect(view.calls).toEqual([]);
    expect(view.render()).toContain("I integrate (never commits)");
  });

  it("I inspects the retained result, confirms, then integrates it", async () => {
    const view = harness({ data: withPending() });

    view.input(KEY.down);
    view.input("I");
    await view.settle();
    expect(view.calls).toContain("inspectIntegration:pi-1");
    expect(view.render()).toContain("Integrate these changes into the parent worktree");

    view.input("y");
    await view.settle();
    expect(view.calls).toContain("integrateIntegration:pi-1");
  });

  it("X confirms before discarding", async () => {
    const view = harness({ data: withPending() });

    view.input(KEY.down);
    view.input("X");
    await view.settle();
    expect(view.calls).toEqual(["inspectIntegration:pi-1"]);
    expect(view.render()).toContain("Discard these changes for good?");

    view.input("y");
    await view.settle();
    expect(view.calls).toContain("discardIntegration:pi-1");
  });

  it("refuses to treat a pending integration as a workspace", async () => {
    const view = harness({ data: withPending() });

    view.input(KEY.down);
    view.input("D");
    await view.settle();

    expect(view.calls).toEqual([]);
    expect(view.render()).toContain("press I to integrate it or X to discard it");
  });

  it("V shows the diagnostics report in the detail column and changes nothing", async () => {
    const view = harness({
      data: withPending(),
      actionResults: {
        diagnostics: { ok: true, message: "pi-workspaces status\nbinding: primary(unbound)" },
      },
    });

    view.input("V");
    await view.settle();

    expect(view.calls).toContain("diagnostics");
    expect(view.render()).toContain("Diagnostics");
    expect(view.render()).toContain("binding: primary(unbound)");
  });
});
