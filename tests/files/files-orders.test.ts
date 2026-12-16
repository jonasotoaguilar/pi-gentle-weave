import { describe, expect, it } from "vitest";
import {
  buildRows,
  everyGroupFolded,
  foldsFor,
  groupKey,
  holderGroup,
  holderKeys,
  nextOrder,
  ORDERS,
  toggleEveryFold,
  toggleFold,
} from "../../lib/files/files-orders.ts";

interface Entry {
  path: string;
  state: string;
  mtimeMs?: number;
}

interface Row {
  kind: string;
  depth: number;
  label?: string;
  key?: string;
  folded?: boolean;
  showDirectory?: boolean;
  entry?: Entry;
}

function entry(path: string, state: string, mtimeMs?: number): Entry {
  const value: Entry = { path, state };
  if (mtimeMs !== undefined) value.mtimeMs = mtimeMs;
  return value;
}

const ENTRIES: Entry[] = [
  entry("lib/view-layout.js", "modified", 3000),
  entry("README.md", "clean", 1500),
  entry("lib/files-orders.js", "new", 5000),
  entry("AGENTS.md", "clean", 1000),
  entry("lib/odd-prompt/odd-worktrees.md", "clean", 2000),
  entry("docs/reference.md", "modified", 4000),
  entry("tools/files-orders.test.js", "new", 3500),
  entry("LICENSE", "clean", 800),
];

function shape(rows: Row[]): string[] {
  return rows.map((row) => {
    const indent = "  ".repeat(row.depth);
    if (row.kind === "group") return `${indent}[${row.label}]${row.folded ? " folded" : ""}`;
    return `${indent}${row.entry?.path}${row.showDirectory ? " (dir)" : ""}`;
  });
}

function paths(rows: Row[]): string[] {
  return rows.filter((row) => row.kind === "file").map((row) => row.entry?.path ?? "");
}

describe("files-orders", () => {
  it("cycles files -> tree -> ext and back, falling back to files for unknown orders", () => {
    expect(ORDERS).toEqual(["files", "tree", "ext"]);
    expect(nextOrder("files")).toBe("tree");
    expect(nextOrder("tree")).toBe("ext");
    expect(nextOrder("ext")).toBe("files");
    expect(nextOrder("bogus")).toBe("files");
  });

  it("sorts the flat files order changed-first by recency then clean by path", () => {
    expect(paths(buildRows(ENTRIES, { order: "files" }))).toEqual([
      "lib/files-orders.js",
      "docs/reference.md",
      "tools/files-orders.test.js",
      "lib/view-layout.js",
      "AGENTS.md",
      "LICENSE",
      "README.md",
      "lib/odd-prompt/odd-worktrees.md",
    ]);
  });

  it("builds the tree folder groups with subfolders before files", () => {
    expect(shape(buildRows(ENTRIES, { order: "tree" }))).toEqual([
      "[docs]",
      "  docs/reference.md",
      "[lib]",
      "  [odd-prompt]",
      "    lib/odd-prompt/odd-worktrees.md",
      "  lib/files-orders.js",
      "  lib/view-layout.js",
      "[tools]",
      "  tools/files-orders.test.js",
      "AGENTS.md",
      "LICENSE",
      "README.md",
    ]);
  });

  it("folds a tree group by its full path key and hides its descendants", () => {
    expect(shape(buildRows(ENTRIES, { order: "tree", folded: new Set(["lib"]) }))).toEqual([
      "[docs]",
      "  docs/reference.md",
      "[lib] folded",
      "[tools]",
      "  tools/files-orders.test.js",
      "AGENTS.md",
      "LICENSE",
      "README.md",
    ]);
  });

  it("groups by extension with the extensionless group last", () => {
    expect(shape(buildRows(ENTRIES, { order: "ext" }))).toEqual([
      "[.js]",
      "  lib/files-orders.js (dir)",
      "  lib/view-layout.js (dir)",
      "  tools/files-orders.test.js (dir)",
      "[.md]",
      "  AGENTS.md (dir)",
      "  README.md (dir)",
      "  docs/reference.md (dir)",
      "  lib/odd-prompt/odd-worktrees.md (dir)",
      "[(none)]",
      "  LICENSE (dir)",
    ]);
  });

  it("filters by smart-case fuzzy query and forces folded groups open", () => {
    expect(paths(buildRows(ENTRIES, { order: "files", query: "readme" }))).toEqual(["README.md"]);
    expect(paths(buildRows(ENTRIES, { order: "files", query: "ReAdMe" }))).toEqual([]);
    const filtered = buildRows(ENTRIES, {
      order: "tree",
      folded: new Set(["lib", "tools"]),
      query: "orders",
    }) as Row[];
    expect(shape(filtered)).toEqual([
      "[lib]",
      "  lib/files-orders.js",
      "[tools]",
      "  tools/files-orders.test.js",
    ]);
  });

  it("tracks fold state per order, names holder groups, and toggles every group", () => {
    const group = { kind: "group", key: "lib", label: "lib", depth: 0, folded: false };
    const folded = new Set<string>();
    expect(toggleFold(group, folded)).toBe(true);
    expect([...folded]).toEqual(["lib"]);
    expect(toggleFold(group, folded)).toBe(true);
    expect(folded.size).toBe(0);
    expect(toggleFold({ kind: "file", entry: ENTRIES[0] }, folded)).toBe(false);

    expect(groupKey({ kind: "group", key: "x" })).toBe("x");
    expect(groupKey({ kind: "file" })).toBe(null);

    const tree = buildRows(ENTRIES, { order: "tree" }) as Row[];
    const nested = tree.findIndex(
      (row) => row.kind === "file" && row.entry?.path === "lib/odd-prompt/odd-worktrees.md",
    );
    expect(holderGroup(tree, nested)?.key).toBe("lib/odd-prompt");
    expect(holderKeys("lib/odd-prompt/odd-worktrees.md", "tree")).toEqual([
      "lib",
      "lib/odd-prompt",
    ]);
    expect(holderKeys("LICENSE", "ext")).toEqual([""]);
    expect(holderKeys("src/web/test.ts", "files")).toEqual([]);
    expect(foldsFor(ENTRIES, "tree", "lib/odd-prompt/odd-worktrees.md")).toEqual(
      new Set(["docs", "tools"]),
    );
    expect(foldsFor(ENTRIES, "files", "README.md").size).toBe(0);
    expect(everyGroupFolded(ENTRIES, "ext", new Set(["js", "md", ""]))).toBe(true);
    const allFolded = foldsFor(ENTRIES, "tree", "lib/odd-prompt/odd-worktrees.md");
    expect(toggleEveryFold(ENTRIES, "tree", allFolded)).toBe(true);
    expect([...allFolded].sort()).toEqual(["docs", "lib", "lib/odd-prompt", "tools"]);
    expect(toggleEveryFold(ENTRIES, "tree", allFolded)).toBe(true);
    expect(allFolded.size).toBe(0);
    expect(toggleEveryFold(ENTRIES, "files", new Set())).toBe(false);
  });
});
