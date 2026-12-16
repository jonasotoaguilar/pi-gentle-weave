import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAddedLineRanges,
  formatAge,
  listRepositoryEntries,
  listRepositoryFiles,
  parseHunkRanges,
  readFilePreview,
} from "../../lib/files/files-index.ts";

const scratch: string[] = [];

afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface RunnerCall {
  args: string[];
  opts: { cwd?: string; timeoutMs?: number } | undefined;
}

function fakeRunner(answer: (args: string[]) => unknown) {
  const calls: RunnerCall[] = [];
  const run = async (args: string[], opts?: { cwd?: string; timeoutMs?: number }) => {
    calls.push({ args: [...args], opts });
    const reply = answer(args);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { run, calls };
}

const LIST_ARGV = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
const _STATUS_ARGV = [
  "--no-optional-locks",
  "status",
  "--porcelain=v1",
  "-z",
  "--untracked-files=all",
];

describe("files-index listing", () => {
  it("lists Git's cached and untracked files sorted by code unit", async () => {
    const { run, calls } = fakeRunner(() => ({
      status: 0,
      stdout: "b.js\0a.ts\0b.js\0",
      stderr: "",
    }));
    await expect(listRepositoryFiles({ run, cwd: "/repo" })).resolves.toEqual({
      ok: true,
      files: ["a.ts", "b.js"],
    });
    expect(calls[0]?.args).toEqual(LIST_ARGV);
    expect(calls[0]?.opts?.cwd).toBe("/repo");
    expect(calls[0]?.opts?.timeoutMs).toBeGreaterThan(0);
  });

  it("turns not-a-repository and runner failures into sentences", async () => {
    const outside = fakeRunner(() => ({
      status: 128,
      stdout: "",
      stderr: "fatal: not a git repository (or any of the parent directories): .git",
    }));
    await expect(
      listRepositoryFiles({ run: outside.run, cwd: "/tmp/not-a-repo" }),
    ).resolves.toEqual({
      ok: false,
      message: "Not a Git repository: /tmp/not-a-repo.",
    });
    const rejected = fakeRunner(() => new Error("boom"));
    await expect(listRepositoryFiles({ run: rejected.run, cwd: "/repo" })).resolves.toEqual({
      ok: false,
      message: "Cannot list repository files: boom.",
    });
    await expect(listRepositoryFiles({ cwd: "/repo" })).resolves.toEqual({
      ok: false,
      message: "Cannot list repository files: no Git runner was supplied.",
    });
  });

  it("marks changed files first by recency and clean files by path", async () => {
    const root = await mkdtemp(join(tmpdir(), "files-index-"));
    scratch.push(root);
    const now = Date.parse("2024-05-01T12:00:00Z");
    await mkdir(join(root, "src"), { recursive: true });
    const dirty = join(root, "src/a.ts");
    await writeFile(dirty, "a\n");
    const untracked = join(root, "notes.md");
    await writeFile(untracked, "notes\n");
    await utimes(dirty, new Date(now - 3_600_000), new Date(now - 3_600_000));
    await utimes(untracked, new Date(now - 42_000), new Date(now - 42_000));

    const { run } = fakeRunner((args) => {
      if (args[0] === "ls-files")
        return { status: 0, stdout: "src/a.ts\0notes.md\0clean.md\0", stderr: "" };
      if (args[0] === "--no-optional-locks") {
        return { status: 0, stdout: " M src/a.ts\0?? notes.md\0", stderr: "" };
      }
      if (args[0] === "rev-parse") return { status: 0, stdout: `${root}\n`, stderr: "" };
      return { status: 1, stdout: "", stderr: "unexpected" };
    });

    const listing = await listRepositoryEntries({ run, cwd: "/repo", now });
    expect("entries" in listing).toBe(true);
    if (!("entries" in listing)) return;
    expect(listing.entries.map((entry) => [entry.path, entry.state])).toEqual([
      ["notes.md", "new"],
      ["src/a.ts", "modified"],
      ["clean.md", "clean"],
    ]);
  });
});

describe("files-index preview and ranges", () => {
  it("reads a whole text file, reports binary content, and refuses escapes", async () => {
    const root = await mkdtemp(join(tmpdir(), "files-preview-"));
    scratch.push(root);
    await writeFile(join(root, "text.js"), "one\ntwo\n");
    await writeFile(join(root, "binary.bin"), Buffer.from([0x00, 0x01, 0xff]));
    await chmod(join(root, "text.js"), 0o600);

    expect(readFilePreview(root, "text.js")).toEqual({ kind: "text", lines: ["one", "two"] });
    expect(readFilePreview(root, "binary.bin")).toEqual({
      kind: "binary",
      message: "Binary file — preview not available.",
    });
    expect(readFilePreview(root, "../outside")).toEqual({
      kind: "error",
      message: "Cannot read ../outside: outside the checkout.",
    });
    expect(readFilePreview(root, "missing.js")).toEqual({
      kind: "error",
      message: "Cannot read missing.js (ENOENT).",
    });
  });

  it("formats ages and parses added hunk ranges", () => {
    const now = 1_700_000_000_000;
    expect(formatAge(now - 30_000, now)).toBe("30s");
    expect(formatAge(now - 5 * 60_000, now)).toBe("5m");
    expect(formatAge(now - 2 * 3_600_000, now)).toBe("2h");
    expect(parseHunkRanges("@@ -1,0 +2,3 @@\n@@ -9 +10 @@\n")).toEqual({
      ok: true,
      ranges: [
        { start: 2, count: 3 },
        { start: 10, count: 1 },
      ],
    });
    expect(parseHunkRanges("@@ bad @@")).toEqual({ ok: false });
  });

  it("resolves the merge base once and reads added ranges per path", async () => {
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push([...args]);
      if (args[0] === "merge-base") return { status: 0, stdout: "abc1234\n", stderr: "" };
      if (args[0] === "diff") return { status: 0, stdout: "@@ -0,0 +1,2 @@\n", stderr: "" };
      return { status: 1, stdout: "", stderr: "" };
    };
    const added = createAddedLineRanges({ run: run as never, cwd: "/repo", comparison: "main" });
    await expect(added("a.js")).resolves.toEqual({ ok: true, ranges: [{ start: 1, count: 2 }] });
    await expect(added("b.js")).resolves.toEqual({ ok: true, ranges: [{ start: 1, count: 2 }] });
    expect(calls.filter((args) => args[0] === "merge-base")).toHaveLength(1);
    expect(calls.filter((args) => args[0] === "diff")).toHaveLength(2);
  });
});
