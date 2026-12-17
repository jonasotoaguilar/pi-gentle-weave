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
  workspaceName: "parent-work",
  childPath: "/tmp/child-work",
} as const;

function withPending() {
  return managerData({ workspaces: [WORKSPACE], integrations: [PENDING] });
}

describe("pending integrations are not part of the workspace panel", () => {
  it("never lists pending integration rows or their keys, even when data carries them", () => {
    const view = harness({ data: withPending() });

    const rendered = view.render();
    expect(rendered).not.toContain("Pending integrations");
    expect(rendered).not.toContain("parent-work · worker");
    expect(rendered).not.toContain("[I] integrate");
    expect(rendered).not.toContain("[X] discard");
    expect(rendered).toContain("[X] close");
  });

  it("search filters only workspaces and never surfaces pending integration rows", async () => {
    const view = harness({ data: withPending() });
    view.input("/");
    for (const char of "afas") view.input(char);
    view.input("\r");
    await view.settle();

    const rendered = view.render();
    expect(rendered).toContain('no workspace matches "afas"');
    expect(rendered).not.toContain("Pending integrations");
    expect(rendered).not.toContain("parent-work · worker");
    expect(rendered).not.toContain("pending");
  });
});
