import { describe, expect, it } from "vitest";
import {
  canonicalOddPath,
  classifyOddEvent,
  isOddTaskPath,
  parseOddTaskFile,
  progressSource,
} from "../../../src/core/odd/index.ts";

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

  it("counts a task as done only for done, [x]/[X] or ✅ statuses, case-insensitively", () => {
    const parsed = parseOddTaskFile(FEATURE_MD, "odd/tasks/pi-workspaces.md");
    expect(parsed.progress).toEqual({ done: 4, total: 5 });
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

  it("returns unavailable when there is no Tasks table", () => {
    const markdown = "# Feature\n\n## Specs\n\n- S1: something\n\n## Log\n\n- L1: started\n";
    const parsed = parseOddTaskFile(markdown, "odd/tasks/no-tasks.md");
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toBe("unavailable");
  });

  it("returns unavailable for a table missing the Status column", () => {
    const markdown = [
      "## Tasks",
      "",
      "| ID | Specs | Work |",
      "|---|---|---|",
      "| T1 | S1 | Work |",
    ].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/garbled-columns.md");
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toBe("unavailable");
  });

  it("returns unavailable for a header row without a separator row", () => {
    const markdown = ["## Tasks", "", "| ID | Status |", "| T1 | done |"].join("\n");
    const parsed = parseOddTaskFile(markdown, "odd/tasks/garbled-no-separator.md");
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toBe("unavailable");
  });

  it("returns unavailable for entirely unrelated markdown", () => {
    const parsed = parseOddTaskFile("# Notes\n\nSome prose, no structure.\n", "odd/tasks/x.md");
    expect(parsed.title).toBe("Notes");
    expect(parsed.specs).toEqual([]);
    expect(parsed.tasks).toEqual([]);
    expect(parsed.progress).toBe("unavailable");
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
    expect(first.progress).toEqual({ done: 4, total: 5 });
    expect(second.progress).toEqual({ done: 0, total: 1 });
  });

  it("rejects a traversing ODD path", () => {
    expect(() => parseOddTaskFile(FEATURE_MD, "../odd/tasks/pi-workspaces.md")).toThrow(
      /odd path/i,
    );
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
