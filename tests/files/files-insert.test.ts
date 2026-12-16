import { describe, expect, it } from "vitest";
import {
  fileReference,
  formatFileInsertion,
  formatFileNotes,
} from "../../lib/files/files-insert.ts";

const MAIN = { root: "/repo", kind: "main", cwd: "/repo" };
const WORKTREE = { root: "/home/dev/odd-worktrees/feature", kind: "worktree", cwd: "/repo" };
const SUBDIRECTORY = { root: "/repo", kind: "main", cwd: "/repo/packages/app" };

interface Note {
  path: string;
  start?: number;
  end?: number;
  comment?: string;
}

describe("files-insert", () => {
  it("inserts files of the session checkout as @ references and other checkouts absolutely", () => {
    expect(formatFileInsertion(["AGENTS.md", "src/index.js"], MAIN)).toBe(
      "@AGENTS.md @src/index.js",
    );
    expect(formatFileInsertion(["src/index.js"], WORKTREE)).toBe(
      "/home/dev/odd-worktrees/feature/src/index.js",
    );
    expect(formatFileInsertion(["src/index.js", "src/index.js"], WORKTREE)).toBe(
      "/home/dev/odd-worktrees/feature/src/index.js",
    );
  });

  it("names files below a session subdirectory from that cwd and others absolutely", () => {
    expect(formatFileInsertion(["packages/app/src/index.js"], SUBDIRECTORY)).toBe("@src/index.js");
    expect(formatFileInsertion(["lib/view-layout.js"], SUBDIRECTORY)).toBe(
      "/repo/lib/view-layout.js",
    );
    expect(formatFileInsertion(["src\\index.js"], MAIN)).toBe("@src/index.js");
  });

  it("returns an empty reference list for an empty selection", () => {
    expect(formatFileInsertion([], MAIN)).toBe("");
    expect(fileReference(MAIN, "")).toBe("");
  });

  it("formats fragments ascending with their comments and whole-file notes first", () => {
    const notes: Note[] = [
      { path: "src/auth.js", start: 200, end: 242, comment: "second" },
      { path: "src/register.js", comment: "whole file" },
      { path: "src/auth.js", start: 172, end: 183, comment: "first" },
    ];
    expect(formatFileNotes(["src/index.js", "src/auth.js", "src/register.js"], notes, MAIN)).toBe(
      [
        "- @src/index.js",
        "- @src/auth.js:172-183 · first",
        "- @src/auth.js:200-242 · second",
        "- @src/register.js · whole file",
      ].join("\n"),
    );
  });

  it("keeps an absolute reference for another checkout and collapses newlines in comments", () => {
    expect(
      formatFileNotes(
        ["src/auth.js"],
        [{ path: "src/auth.js", start: 10, end: 12, comment: "  revisar\n\nbien  " }],
        WORKTREE,
      ),
    ).toBe("- /home/dev/odd-worktrees/feature/src/auth.js:10-12 · revisar bien");
  });

  it("ignores notes for files outside the selection", () => {
    expect(
      formatFileNotes(
        ["AGENTS.md"],
        [{ path: "src/other.js", comment: "outside" }, { path: "AGENTS.md" }],
        MAIN,
      ),
    ).toBe("- @AGENTS.md");
  });
});
