import { describe, expect, it } from "vitest";
import { ORCHESTRATOR_BLOCK, ORCHESTRATOR_DEGRADED_BLOCK } from "../../lib/prompt/blocks.ts";

/** The pre-I12 orchestrator block length: the budget the replacement must hold. */
const LENGTH_BUDGET = 1106;

const FORBIDDEN_TOOL_NAMES = [
  "workspace_create",
  "workspace_new",
  "workspace_open",
  "worktree_create",
  "session_worktree_register",
  "subagent_run",
  "subagent_continue",
  "workspace_root",
  "repository_root",
];

describe("orchestrator section (I12, ODD-first)", () => {
  it("names the ODD path shape a workspace is", () => {
    expect(ORCHESTRATOR_BLOCK).toContain("odd/tasks/<feature>.md");
  });

  it("teaches write-the-ODD-first, the write redirect and the session association", () => {
    expect(ORCHESTRATOR_BLOCK).toContain("before changing any source");
    expect(ORCHESTRATOR_BLOCK).toContain("creates the worktree and branch");
    expect(ORCHESTRATOR_BLOCK).toContain("redirects the write there");
    expect(ORCHESTRATOR_BLOCK).toContain("associates this session with it");
  });

  it("says worktrees are created by writing the ODD, with no worktree tool", () => {
    expect(ORCHESTRATOR_BLOCK).toContain("Create worktrees by writing the ODD");
    expect(ORCHESTRATOR_BLOCK).toMatch(/there is no worktree tool/i);
    expect(ORCHESTRATOR_BLOCK).toContain("`git worktree add` is not part of this route");
  });

  it("covers the primary-checkout refusal on its principal branch", () => {
    expect(ORCHESTRATOR_BLOCK).toContain("primary checkout on its principal branch");
    expect(ORCHESTRATOR_BLOCK).toContain("writes are blocked");
    expect(ORCHESTRATOR_BLOCK).toContain("write an ODD for a worktree, or switch branches");
  });

  it("covers delegation as a worker worktree of the parent ODD", () => {
    expect(ORCHESTRATOR_BLOCK).toContain("worker worktree of that ODD");
    expect(ORCHESTRATOR_BLOCK).toContain("the child reads the ODD and returns its result");
  });

  it("covers association without a move for an ODD owned elsewhere", () => {
    expect(ORCHESTRATOR_BLOCK).toContain("associated, not moved to");
    expect(ORCHESTRATOR_BLOCK).toContain("this session stays where it is");
    expect(ORCHESTRATOR_BLOCK).toContain("read and edit there");
  });

  it("covers adoption in place of a worktree that appears some other way", () => {
    expect(ORCHESTRATOR_BLOCK).toContain("adopted in place");
    expect(ORCHESTRATOR_BLOCK).toContain("reading and editing there is fine");
  });

  it("states the facts in order: ODD, write-and-move, refusal, delegation, association, adoption", () => {
    const markers = [
      "odd/tasks/<feature>.md",
      "redirects the write there",
      "primary checkout on its principal branch",
      "worker worktree of that ODD",
      "associated, not moved to",
      "adopted in place",
    ];
    const positions = markers.map((marker) => ORCHESTRATOR_BLOCK.indexOf(marker));
    for (const position of positions) expect(position).toBeGreaterThanOrEqual(0);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(new Set(positions).size).toBe(positions.length);
  });

  it("holds the previous section's length budget and stays a plain section", () => {
    expect(ORCHESTRATOR_BLOCK.length).toBeLessThanOrEqual(LENGTH_BUDGET);
    for (const line of ORCHESTRATOR_BLOCK.split("\n")) {
      expect(line.startsWith("#")).toBe(false);
    }
  });

  it("names no tool this plugin does not register and does not re-teach candidate_changes", () => {
    const lower = `${ORCHESTRATOR_BLOCK}\n${ORCHESTRATOR_DEGRADED_BLOCK}`.toLowerCase();
    for (const name of FORBIDDEN_TOOL_NAMES) {
      expect(lower).not.toContain(name);
    }
    expect(lower).not.toContain("worker_reconcile");
    expect(lower).not.toContain("candidate_changes");
  });

  it("mentions no plugin other than this one and Gentle Shell", () => {
    expect(ORCHESTRATOR_BLOCK).not.toMatch(/gentle-pi|opencode|claude code/i);
    expect(ORCHESTRATOR_DEGRADED_BLOCK).toContain("Gentle Shell");
  });
});

describe("degraded orchestrator section", () => {
  it("is shorter than the full section and says writes are unavailable this session", () => {
    expect(ORCHESTRATOR_DEGRADED_BLOCK.length).toBeGreaterThan(0);
    expect(ORCHESTRATOR_DEGRADED_BLOCK.length).toBeLessThan(ORCHESTRATOR_BLOCK.length);
    expect(ORCHESTRATOR_DEGRADED_BLOCK).toMatch(/writes are unavailable/i);
    expect(ORCHESTRATOR_DEGRADED_BLOCK).toMatch(/unavailable this session/i);
  });

  it("does not teach the move to a session that cannot write", () => {
    expect(ORCHESTRATOR_DEGRADED_BLOCK).not.toContain("odd/tasks/");
    expect(ORCHESTRATOR_DEGRADED_BLOCK).not.toContain("git worktree add");
  });
});
