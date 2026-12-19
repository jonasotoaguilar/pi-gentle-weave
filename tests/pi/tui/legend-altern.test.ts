import { describe, expect, it } from "vitest";
import type { ManagerViewState } from "../../../lib/tui/types.ts";
import { actionLegend } from "../../../lib/tui/view.ts";
import { sessionRow, workspaceRow } from "./helpers.ts";

const view = (overrides: Partial<ManagerViewState> = {}): ManagerViewState => ({
  pane: "workspaces",
  workspaceIndex: 0,
  sessionIndex: 0,
  allProjects: false,
  candidateIndex: null,
  ...overrides,
});

const plain = workspaceRow({
  id: "ws-1",
  displayName: "plain-work",
  sessions: [sessionRow({ id: "s-1", name: "First conversation" })],
  sessionCount: 1,
});

// The whole legend flattened in paint order: its first token is what a reader
// meets at the left edge (S2), and that token is exactly `⇄ altern` (S1).
function expectAlternFirst(lines: string[]): void {
  const flat = lines.join(" · ");
  expect(flat.split(" · ")[0]).toBe("⇄ altern");
  expect(flat).not.toMatch(/altern (focus|back|candidates|sessions|select|deselect)\b/);
  expect(flat).toContain("⇄ altern");
  expect(flat.match(/altern/g)).toHaveLength(1);
}

describe("workspace manager legend: plain altern, always first (S1, S2)", () => {
  it("general pane: altern precedes enter with no navigation arrow token", () => {
    const lines = actionLegend(view(), { kind: "managed", workspace: plain });
    expectAlternFirst(lines);
    const flat = lines.join(" · ");
    expect(flat).toContain("enter files");
    expect(flat).not.toContain("↑↓");
    expect(flat).not.toContain("navigate");
  });

  it("general pane with nothing focused: altern first, no arrow token", () => {
    const lines = actionLegend(view(), null);
    expectAlternFirst(lines);
    expect(lines.join(" · ")).not.toContain("↑↓");
  });

  it("omits enter files for a row that belongs to another project, keeping it for the current one", () => {
    const other = workspaceRow({
      id: "ws-2",
      displayName: "other-project-work",
      repositoryId: "repo-2",
      sessions: [sessionRow({ id: "s-2", name: "Other conversation" })],
      sessionCount: 1,
    });
    const flat = (repositoryId: string | null) =>
      actionLegend(view(), { kind: "managed", workspace: other }, 0, repositoryId).join(" · ");
    expect(flat("repo-1")).not.toContain("enter files");
    expect(flat("repo-1")).toContain("⇄ altern");
    expect(flat("repo-2")).toContain("enter files");
  });

  it("sessions pane: altern precedes resume and delete, without arrows", () => {
    const lines = actionLegend(view({ pane: "sessions" }), {
      kind: "managed",
      workspace: plain,
    });
    expectAlternFirst(lines);
    const flat = lines.join(" · ");
    expect(flat).toContain("enter resume");
    expect(flat).toContain("x delete");
    expect(flat).not.toContain("↑↓");
  });

  it("sessions pane with candidates ahead: altern is plain, not altern candidates", () => {
    const lines = actionLegend(
      view({ pane: "sessions" }),
      { kind: "managed", workspace: plain },
      1,
    );
    expectAlternFirst(lines);
  });

  it("candidate tab: altern is plain, not altern sessions, and is first", () => {
    const lines = actionLegend(
      view({ pane: "sessions", candidateIndex: 0 }),
      { kind: "managed", workspace: plain },
      1,
    );
    expectAlternFirst(lines);
    expect(lines.join(" · ")).toContain("enter inspect");
  });
});
