import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  canonicalOddPath,
  classifyOddEvent,
  formatOddTaskCounter,
  isOddTaskPath,
  oddTaskCounterForContent,
  parseOddDocument,
  parseOddTaskFile,
  progressAllTasksDone,
  progressSource,
  taskRowDone,
} from "../../../lib/odd/index.ts";

/** Inline copy of the real `odd/tasks/*.md` shape (see odd/tasks/pi-workspaces.md). */
const FEATURE_MD = `# pi-workspaces — build the extension

Build the whole product described in the PRD.

## Specs

- S1: "construye todo el proyecto"
- S2: "usa single pr nomas"

## Tasks

| ID | Specs | Work | Route | Status |
|---|---|---|---|---|
| T0 | S1 | Domain types | inline | done |
| T1 | S1,S7 | Git layer | worker | in progress |
| T3 | S1,S7 | Pure helpers | worker | ✅ done |
| T4 | S1 | Workspace lifecycle | worker | [x] |
| T5 | S1 | Reconciliation | worker | [X] |

## Log

- L1: "bien, comenzemos con el desarrollo de este proyecto"
`;

describe("parseOddTaskFile", () => {
  it("parses title, specs, tasks and log from the real ODD format", () => {
    const parsed = parseOddTaskFile(FEATURE_MD, "odd/tasks/pi-workspaces.md");

    expect(parsed.path).toBe("odd/tasks/pi-workspaces.md");
    expect(parsed.title).toBe("pi-workspaces — build the extension");
    expect(parsed.specs).toEqual([
      { id: "S1", text: '"construye todo el proyecto"' },
      { id: "S2", text: '"usa single pr nomas"' },
    ]);
    expect(parsed.tasks.map((task) => task.id)).toEqual(["T0", "T1", "T3", "T4", "T5"]);
    expect(parsed.tasks[0]).toEqual({
      id: "T0",
      specs: ["S1"],
      work: "Domain types",
      route: "inline",
      status: "done",
    });
    expect(parsed.tasks[1]?.specs).toEqual(["S1", "S7"]);
    expect(parsed.tasks[1]?.status).toBe("in progress");
  });

  it("counts earlier tasks as done once a later task is done (tasks run in order)", () => {
    const parsed = parseOddTaskFile(FEATURE_MD, "odd/tasks/pi-workspaces.md");
    expect(parsed.progress).toEqual({ done: 5, total: 5 });
  });

  it("accepts an uppercase DONE status", () => {
    const markdown = [
      "# Feature",
      "",
      "## Tasks",
      "",
      "| ID | Status |",
      "|---|---|",
      "| T1 | DONE |",
      "| T2 | Todo |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/feature.md");
    expect(parsed.progress).toEqual({ done: 1, total: 2 });
  });

  it("locates columns by header name and tolerates extra columns and whitespace", () => {
    const markdown = [
      "## Tasks",
      "",
      "|   Status   | Extra |  ID  | Specs | Notes | Route | Work |",
      "|------------|-------|------|-------|-------|-------|------|",
      "| done       | x     |  T7  | S2,S3 | note  | inline | Parsing |",
      "| todo       | y     |  T8  | S4    |       | worker | Wiring  |",
    ].join("\n");

    const parsed = parseOddTaskFile(markdown, "odd/tasks/columns.md");

    expect(parsed.tasks).toEqual([
      { id: "T7", specs: ["S2", "S3"], work: "Parsing", route: "inline", status: "done" },
      { id: "T8", specs: ["S4"], work: "Wiring", route: "worker", status: "todo" },
    ]);
    expect(parsed.progress).toEqual({ done: 1, total: 2 });
  });

  it("keeps escaped pipes inside a cell", () => {
    const markdown = [
      "## Tasks",
      "",
      "| ID | Work | Status |",
      "|---|---|---|",
      "| T1 | a \\| b | done |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/escaped.md");
    expect(parsed.tasks[0]?.work).toBe("a | b");
  });

  it("reports 0/0 when there is no Tasks section", () => {
    const markdown = "# Feature\n\n## Specs\n\n- S1: something\n\n## Log\n\n- L1: started\n";
    const parsed = parseOddTaskFile(markdown, "odd/tasks/no-tasks.md");
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toEqual({ done: 0, total: 0 });
  });

  it("reports 0/0 for a table missing the Status column (no recognizable task rows)", () => {
    const markdown = [
      "## Tasks",
      "",
      "| ID | Specs | Work |",
      "|---|---|---|",
      "| T1 | S1 | Work |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/garbled-columns.md");
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toEqual({ done: 0, total: 0 });
  });

  it("reports 0/0 for a header row without a separator row", () => {
    const markdown = ["## Tasks", "", "| ID | Status |", "| T1 | done |"].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/garbled-no-separator.md");
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toEqual({ done: 0, total: 0 });
  });

  it("reports 0/0 for entirely unrelated markdown", () => {
    const parsed = parseOddTaskFile("# Notes\n\nSome prose, no structure.\n", "odd/tasks/x.md");
    expect(parsed.title).toBe("Notes");
    expect(parsed.specs).toEqual([]);
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toEqual({ done: 0, total: 0 });
  });

  it("reports 0/0 for an empty Tasks section", () => {
    const parsed = parseOddTaskFile("# F\n\n## Tasks\n\n", "odd/tasks/empty-section.md");
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toEqual({ done: 0, total: 0 });
  });

  it("reports zero tasks without fabricating counts for a valid empty table", () => {
    const markdown = ["## Tasks", "", "| ID | Status |", "|---|---|"].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/empty.md");
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toEqual({ done: 0, total: 0 });
  });

  it("ignores rows from a table outside the Tasks section", () => {
    const markdown = [
      "# Feature",
      "",
      "## Tasks",
      "",
      "| ID | Status |",
      "|---|---|",
      "| T1 | done |",
      "",
      "## Log",
      "",
      "| ID | Status |",
      "|---|---|",
      "| T2 | done |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/sections.md");
    expect(parsed.tasks.map((task) => task.id)).toEqual(["T1"]);
    expect(parsed.progress).toEqual({ done: 1, total: 1 });
  });

  it("keeps multiple ODDs distinguishable by canonical path, title and progress", () => {
    const first = parseOddTaskFile(FEATURE_MD, "./odd/tasks/pi-workspaces.md");
    const second = parseOddTaskFile(
      ["# Other", "", "## Tasks", "", "| ID | Status |", "|---|---|", "| T1 | todo |"].join("\n"),
      "odd/tasks/other.md",
    );

    expect(first.path).not.toBe(second.path);
    expect(first.title).not.toBe(second.title);
    expect(first.progress).toEqual({ done: 5, total: 5 });
    expect(second.progress).toEqual({ done: 0, total: 1 });
  });

  it("rejects a traversing ODD path", () => {
    expect(() => parseOddTaskFile(FEATURE_MD, "../odd/tasks/pi-workspaces.md")).toThrow(
      /odd path/i,
    );
  });
});

describe("shared ODD task counter", () => {
  const valid = [
    "# Feature",
    "",
    "## Tasks",
    "",
    "| ID | Status |",
    "|---|---|",
    "| T1 | done |",
  ].join("\n");
  const emptyTable = ["# Feature", "", "## Tasks", "", "| ID | Status |", "|---|---|"].join("\n");
  const garbled = [
    "# Feature",
    "",
    "## Tasks",
    "",
    "| ID | Specs | Work |",
    "|---|---|---|",
    "| T1 | S1 | Work |",
  ].join("\n");

  it("formats a parsed progress as done/total", () => {
    expect(formatOddTaskCounter({ done: 1, total: 1 })).toBe("1/1");
    expect(formatOddTaskCounter(parseOddDocument(valid).progress)).toBe("1/1");
    expect(oddTaskCounterForContent(valid)).toBe("1/1");
  });

  it("formats a valid empty table as 0/0", () => {
    expect(formatOddTaskCounter({ done: 0, total: 0 })).toBe("0/0");
    expect(oddTaskCounterForContent(emptyTable)).toBe("0/0");
  });

  it("formats a synthetic unavailable progress as unknown, but readable zero-task content as 0/0", () => {
    expect(formatOddTaskCounter("unavailable")).toBe("unknown");
    expect(oddTaskCounterForContent(garbled)).toBe("0/0");
    expect(oddTaskCounterForContent("# Notes\n\nNo Tasks section.\n")).toBe("0/0");
  });
});

describe("canonical stack-verifier-fixes document (S3)", () => {
  it("parses tasks done===total with specs and log counts > 0 (no unknown)", () => {
    const markdown = readFileSync(
      new URL("../../../odd/tasks/stack-verifier-fixes.md", import.meta.url),
      "utf8",
    );
    const parsed = parseOddDocument(markdown);
    expect(parsed.progress).not.toBe("unavailable");
    expect(parsed.specs.length).toBeGreaterThan(0);
    expect(parsed.logs.length).toBeGreaterThan(0);
    expect(parsed.tasks.length).toBeGreaterThan(0);
    expect(parsed.progress).toEqual({ done: parsed.tasks.length, total: parsed.tasks.length });
    expect(oddTaskCounterForContent(markdown)).not.toBe("unknown");
  });
});

describe("canonicalOddPath", () => {
  it("normalizes repository-relative paths", () => {
    expect(canonicalOddPath("./odd/tasks/pi-workspaces.md")).toBe("odd/tasks/pi-workspaces.md");
    expect(canonicalOddPath("odd//tasks/./pi-workspaces.md")).toBe("odd/tasks/pi-workspaces.md");
    expect(canonicalOddPath("odd/tasks/pi-workspaces.md")).toBe("odd/tasks/pi-workspaces.md");
  });

  it("rejects traversal and absolute paths", () => {
    expect(() => canonicalOddPath("odd/tasks/../tasks/x.md")).toThrow(/odd path/i);
    expect(() => canonicalOddPath("../odd/tasks/x.md")).toThrow(/odd path/i);
    expect(() => canonicalOddPath("/odd/tasks/x.md")).toThrow(/odd path/i);
    expect(() => canonicalOddPath("C:\\odd\\tasks\\x.md")).toThrow(/odd path/i);
    expect(() => canonicalOddPath("")).toThrow(/odd path/i);
  });
});

describe("isOddTaskPath", () => {
  it("accepts odd/tasks/*.md", () => {
    expect(isOddTaskPath("odd/tasks/pi-workspaces.md")).toBe(true);
    expect(isOddTaskPath("./odd/tasks/feature.md")).toBe(true);
  });

  it("rejects anything else", () => {
    expect(isOddTaskPath("odd/tasks/nested/feature.md")).toBe(false);
    expect(isOddTaskPath("odd/tasks/feature.txt")).toBe(false);
    expect(isOddTaskPath("odd/feature.md")).toBe(false);
    expect(isOddTaskPath("tasks/feature.md")).toBe(false);
    expect(isOddTaskPath("../odd/tasks/feature.md")).toBe(false);
    expect(isOddTaskPath("/odd/tasks/feature.md")).toBe(false);
    expect(isOddTaskPath("odd/tasks/")).toBe(false);
  });
});

describe("classifyOddEvent", () => {
  const qualifying = ["created", "selected_for_execution", "confirmed_edit"] as const;
  const nonQualifying = ["read", "listed", "exists", "inherited", "unconfirmed_edit"] as const;

  it.each(qualifying)("marks %s as ownership/identity qualifying", (kind) => {
    expect(classifyOddEvent({ kind })).toEqual({ kind, qualifying: true });
  });

  it.each(nonQualifying)("marks %s as not qualifying", (kind) => {
    expect(classifyOddEvent({ kind })).toEqual({ kind, qualifying: false });
  });

  it("never qualifies an unknown event kind", () => {
    expect(classifyOddEvent({ kind: "mentioned_in_comment" }).qualifying).toBe(false);
    expect(classifyOddEvent({ kind: "" }).qualifying).toBe(false);
  });
});

describe("progressSource", () => {
  it("marks workspace active ODD progress as current", () => {
    expect(progressSource("workspace_active_odd")).toBe("current");
  });

  it("marks recorded session progress as a historical snapshot", () => {
    expect(progressSource("session_snapshot")).toBe("historical_snapshot");
  });
});
describe("parseOddDocument current format and legacy compatibility", () => {
  it("reads current gentle-shell bullet tasks, done only when a commit SHA is present", () => {
    const markdown = [
      "# Current feature",
      "",
      "## Specs",
      "",
      "- **S1** — rule one",
      "- S2 - rule two",
      "",
      "## Tasks",
      "",
      "- T1 [x] S1 — work done. Route: inline. Commit: `250cec03`",
      "- T2 [x] S2 — checkbox only. Route: inline. Commit: this docs commit",
      "- T3 [ ] S1, S2 — pending work",
      "",
      "## Log",
      "",
      '- **L1** (user): "do it"',
      "- L2 — evidence",
      "- not a log entry",
    ].join("\n");
    const parsed = parseOddDocument(markdown);
    expect(parsed.specs).toEqual([
      { id: "S1", text: "rule one" },
      { id: "S2", text: "rule two" },
    ]);
    expect(parsed.logs).toEqual([
      { id: "L1", text: '(user): "do it"' },
      { id: "L2", text: "evidence" },
    ]);
    expect(parsed.tasks.map((task) => task.id)).toEqual(["T1", "T2", "T3"]);
    expect(parsed.tasks[0]).toMatchObject({ specs: ["S1"], route: "inline", status: "done" });
    expect(parsed.progress).toEqual({ done: 1, total: 3 });
  });

  it("accepts legacy tables with done prose, escaped pipes and monotonic earlier tasks", () => {
    const markdown = [
      "# Legacy commit table",
      "",
      "## Tasks",
      "",
      "| ID | Task | Specs | Route | Commits |",
      "|---|---|---|---|---|",
      "| T1 | first | S1 | inline | `9ec89e2` |",
      "| T2 | wrong | S1 | inline | 1 |",
      "| T3 | pending | S2 | inline | todo |",
      "| T4 | done prose | S2 | inline | done — commit `1ef0e30` |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/legacy.md");
    expect(parsed.tasks.map((task) => task.id)).toEqual(["T1", "T2", "T3", "T4"]);
    expect(parsed.tasks[0]).toMatchObject({
      specs: ["S1"],
      work: "first",
      route: "inline",
      status: "`9ec89e2`",
    });
    expect(parsed.progress).toEqual({ done: 4, total: 4 });
  });

  it("marks done prose, merged outcomes and escaped pipes in legacy tables", () => {
    const markdown = [
      "## Tasks",
      "",
      "| ID | Specs | Work | Route | Status |",
      "|---|---|---|---|---|",
      "| W1 | S1 | done before this phase | worker | done — wired in src/pi/extension.ts |",
      '| W2 | S1 | register workspace_reconcile({ action: "inspect" \\| "integrate" \\| "discard", id }) | worker | done — commit 5c85ed6 |',
      "| W3 | S2 | full verification | inline | merged with PR #2 |",
      "| W4 | S2 | next phase | worker | todo |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/legacy-prose.md");
    expect(parsed.tasks.map((task) => task.id)).toEqual(["W1", "W2", "W3", "W4"]);
    expect(parsed.progress).toEqual({ done: 3, total: 4 });
    expect(parsed.tasks[1]?.status).toContain("done");
  });

  it("counts mechanical/evidence tasks with prose statuses such as evidence only", () => {
    const markdown = [
      "## Tasks",
      "",
      "| ID | Task | Specs | Route | Commit |",
      "|---|---|---|---|---|",
      "| T1 | inventory | S1 | explorer | evidence only (L7) |",
      "| T2 | design | S2 | worker | 4b9d3f2 |",
      "| T3 | docs | S2 | inline | done — ready |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/mechanical.md");
    expect(parsed.progress).toEqual({ done: 3, total: 3 });
  });

  it("counts numeric short SHAs and done cells in a Commit column", () => {
    const markdown = [
      "## Tasks",
      "",
      "| ID | Specs | Route | Commit |",
      "|---|---|---|---|",
      "| T1 | S1 | inline: one | done |",
      "| T2 | S2 | inline: two | done |",
      "| T3 | S2 | inline: three | 1087389 |",
      "| T4 | S2 | inline: four | todo |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/commit-cell.md");
    expect(parsed.progress).toEqual({ done: 3, total: 4 });
  });

  it("counts an earlier todo row as done when a later row records a commit", () => {
    const markdown = [
      "## Tasks",
      "",
      "| ID | Specs | Route | Commit |",
      "|---|---|---|---|",
      "| F7 | S6 | verify: rounds | six scoped rounds |",
      "| F8 | S6 | inline: checks | todo |",
      "| F9 | S1 | inline: next | dc345f6 |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/order.md");
    expect(parsed.progress).toEqual({ done: 3, total: 3 });
  });

  it("does not mark a task done for Commit-column placeholders such as this branch (S1)", () => {
    // Regression shape of odd/tasks/skills-panel-ux-pass.md while it was being worked:
    // every row carries `this branch` in Commit, which must read 0/5, never 5/5 finished.
    const rows = ["T1", "T2", "T3", "T4", "T5"].map(
      (id) => `| ${id} | S1 | work ${id} | inline | this branch |`,
    );
    const markdown = [
      "# Skills panel UX pass",
      "",
      "## Tasks",
      "",
      "| ID | Specs | Work | Route | Commit |",
      "|---|---|---|---|---|",
      ...rows,
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/skills-panel-ux-pass.md");
    expect(parsed.tasks.map((task) => task.id)).toEqual(["T1", "T2", "T3", "T4", "T5"]);
    expect(parsed.progress).toEqual({ done: 0, total: 5 });
    expect(progressAllTasksDone(parsed.progress)).toBe(false);
    expect(oddTaskCounterForContent(markdown)).toBe("0/5");
  });

  it("taskRowDone counts only SHA/legacy evidence in Commit, prose only in Status (S1)", () => {
    // Commit-column placeholders are pending, not done.
    for (const placeholder of ["this branch", "inline", "worker", "pending", "todo", "1"]) {
      expect(taskRowDone("", placeholder)).toBe(false);
    }
    // A real SHA or legacy terminal vocabulary in Commit counts.
    expect(taskRowDone("", "`250cec03`")).toBe(true);
    expect(taskRowDone("", "1087389")).toBe(true);
    expect(taskRowDone("", "done")).toBe(true);
    expect(taskRowDone("", "done — commit `1ef0e30`")).toBe(true);
    expect(taskRowDone("", "merged with PR #2")).toBe(true);
    expect(taskRowDone("", "✅")).toBe(true);
    // Prose is reserved for an explicit Status column.
    expect(taskRowDone("evidence only (L7)", "")).toBe(true);
    expect(taskRowDone("done — wired in src/pi/extension.ts", "")).toBe(true);
    expect(taskRowDone("todo", "")).toBe(false);
    expect(taskRowDone("in progress", "")).toBe(false);
    expect(taskRowDone("", "")).toBe(false);
  });

  it("counts Commit placeholders as pending in a table while SHA/legacy rows stay done (S1)", () => {
    const markdown = [
      "## Tasks",
      "",
      "| ID | Specs | Route | Commit |",
      "|---|---|---|---|",
      "| T1 | S1 | inline | inline |",
      "| T2 | S1 | worker | worker |",
      "| T3 | S1 | inline | 250cec03 |",
      "| T4 | S1 | inline | pending |",
    ].join("\n");
    // T3's real SHA is done, so monotonic order counts only T1-T3 (3/4), not T4.
    expect(parseOddDocument(markdown).progress).toEqual({ done: 3, total: 4 });
    const noneDone = [
      "## Tasks",
      "",
      "| ID | Specs | Route | Commit |",
      "|---|---|---|---|",
      "| T1 | S1 | inline | inline |",
      "| T2 | S1 | worker | worker |",
      "| T3 | S1 | inline | pending |",
      "| T4 | S1 | inline | this branch |",
    ].join("\n");
    expect(parseOddDocument(noneDone).progress).toEqual({ done: 0, total: 4 });
  });

  it("counts legacy done/merged Commit cells and explicit Status prose (S1)", () => {
    const commitLegacy = [
      "## Tasks",
      "",
      "| ID | Specs | Route | Commit |",
      "|---|---|---|---|---|",
      "| T1 | S1 | inline | done |",
      "| T2 | S1 | worker | merged with PR #2 |",
      "| T3 | S1 | inline | todo |",
    ].join("\n");
    // done + merged are terminal in Commit too; todo after them stays pending.
    expect(parseOddDocument(commitLegacy).progress).toEqual({ done: 2, total: 3 });

    const statusProse = [
      "## Tasks",
      "",
      "| ID | Specs | Work | Route | Status |",
      "|---|---|---|---|---|",
      "| T1 | S1 | inventory | explorer | evidence only (L7) |",
      "| T2 | S1 | next | worker | todo |",
    ].join("\n");
    // Non-legacy prose in an explicit Status column still counts as done.
    expect(parseOddDocument(statusProse).progress).toEqual({ done: 1, total: 2 });
  });

  it("accepts a Task column that holds task IDs when Commit is present", () => {
    const markdown = [
      "## Tasks",
      "",
      "| Task | Specs | Route | Commit |",
      "|---|---|---|---|",
      "| T1 | S3 | inline | 746f5fd |",
      "| T2 | S4 | inline | todo |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/task-id.md");
    expect(parsed.tasks.map((task) => task.id)).toEqual(["T1", "T2"]);
    expect(parsed.progress).toEqual({ done: 1, total: 2 });
  });

  it("keeps the legacy Status vocabulary only as compatibility and reverts when tasks are added", () => {
    const base = [
      "## Tasks",
      "",
      "| ID | Specs | Work | Route | Status |",
      "|---|---|---|---|---|",
      "| T1 | S1 | one | inline | done — commit |",
      "| T2 | S1 | two | inline | ✅ done |",
    ];
    expect(parseOddTaskFile(base.join("\n"), "odd/tasks/legacy-status.md").progress).toEqual({
      done: 2,
      total: 2,
    });
    const grown = [...base, "| T3 | S2 | three | inline | todo |"];
    expect(parseOddTaskFile(grown.join("\n"), "odd/tasks/legacy-status.md").progress).toEqual({
      done: 2,
      total: 3,
    });
  });
});
