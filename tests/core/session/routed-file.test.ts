import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeRoutedSessionFile } from "../../../lib/session/index.ts";
import { sessionHeader } from "./helpers.ts";

/** Fixed clock and id keep every file name and header assertion deterministic. */
const timestamp = "2026-12-12T04:58:27.770Z";
const clock = { now: () => Date.parse(timestamp) };
const sessionId = "6f1d2f7c-0f5f-4a78-9a3c-51c1d9dd4b21";
const fileName = `2026-12-12T04-58-27-770Z_${sessionId}.jsonl`;

let root: string;
let workspace: string;
let canonicalWorkspace: string;
let sessionDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pi-ws-routed-"));
  workspace = join(root, "workspace");
  await mkdir(workspace);
  canonicalWorkspace = await realpath(workspace);
  sessionDir = join(root, "sessions", "--project--");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** First line of a session file, read exactly as one newline-terminated record. */
async function firstLine(file: string): Promise<string> {
  const text = await readFile(file, "utf8");
  return text.split("\n")[0] ?? "";
}

/** Parent session file the routed session continues from. */
async function writeParent(file: string, id: string): Promise<string> {
  await mkdir(sessionDir, { recursive: true });
  await writeFile(
    file,
    `${sessionHeader({ id, cwd: workspace, timestamp: "2026-12-12T04:00:00.000Z" })}\n`,
  );
  return file;
}

describe("writeRoutedSessionFile", () => {
  it("writes exactly one header line with the documented field order", async () => {
    const result = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      clock,
      newId: () => sessionId,
    });

    const text = await readFile(result.file, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    // One record plus the empty remainder after its terminating newline.
    const written = text.split("\n");
    expect(written).toHaveLength(2);
    expect(written[1]).toBe("");

    const header = JSON.parse(text) as object;
    expect(Object.keys(header)).toEqual(["type", "version", "id", "timestamp", "cwd"]);
    expect(header).toEqual({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp,
      cwd: canonicalWorkspace,
    });
    expect(result.header).toEqual(header);
  });

  it("adds parentSession last only when a parent file was given", async () => {
    const parent = await writeParent(join(sessionDir, "parent.jsonl"), "parent-session");

    const result = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      parentSessionFile: parent,
      clock,
      newId: () => sessionId,
    });

    const header = JSON.parse(await firstLine(result.file));
    expect(Object.keys(header)).toEqual([
      "type",
      "version",
      "id",
      "timestamp",
      "cwd",
      "parentSession",
    ]);
    expect(header.parentSession).toBe(parent);
  });

  it("carries the parent's entries over so the conversation keeps its history", async () => {
    const entries = [
      JSON.stringify({ type: "message", id: "a1", parentId: null, message: { role: "user" } }),
      JSON.stringify({ type: "message", id: "b2", parentId: "a1", message: { role: "assistant" } }),
    ];
    const parent = join(sessionDir, "parent.jsonl");
    await writeParent(parent, "parent-session");
    await writeFile(parent, `${await readFile(parent, "utf8")}${entries.join("\n")}\n`);
    const before = await readFile(parent);

    const result = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      parentSessionFile: parent,
      carryHistory: true,
      clock,
      newId: () => sessionId,
    });

    const lines = (await readFile(result.file, "utf8")).split("\n");
    expect(JSON.parse(lines[0] ?? "").id).toBe(sessionId);
    expect(lines.slice(1)).toEqual([...entries, ""]);
    expect(await readFile(parent)).toEqual(before);
  });

  it("starts empty when history is not asked for, even with a parent", async () => {
    const parent = join(sessionDir, "parent.jsonl");
    await writeParent(parent, "parent-session");
    await writeFile(
      parent,
      `${await readFile(parent, "utf8")}${JSON.stringify({ type: "message" })}\n`,
    );

    const result = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      parentSessionFile: parent,
      clock,
      newId: () => sessionId,
    });

    expect((await readFile(result.file, "utf8")).split("\n")).toHaveLength(2);
  });

  it("writes only the header when the parent file is not a version 3 session", async () => {
    const parent = join(sessionDir, "old.jsonl");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      parent,
      `${sessionHeader({ id: "old", cwd: workspace, timestamp, version: 2 })}\n${JSON.stringify({ type: "message" })}\n`,
    );

    const result = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      parentSessionFile: parent,
      carryHistory: true,
      clock,
      newId: () => sessionId,
    });

    expect((await readFile(result.file, "utf8")).split("\n")).toHaveLength(2);
  });

  it("treats a null parent file as no parent", async () => {
    const result = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      parentSessionFile: null,
      clock,
      newId: () => sessionId,
    });

    const header = JSON.parse(await firstLine(result.file));
    expect(Object.keys(header)).toEqual(["type", "version", "id", "timestamp", "cwd"]);
    expect(header).not.toHaveProperty("parentSession");
  });

  it("rejects a relative workspace path before writing anything", async () => {
    await expect(
      writeRoutedSessionFile({
        sessionDir,
        workspacePath: "relative/workspace",
        clock,
        newId: () => sessionId,
      }),
    ).rejects.toThrow(/absolute/i);

    // The workspace directory is the only entry the fixture created.
    expect(await readdir(root)).toEqual(["workspace"]);
  });

  it("names the file with Pi's convention inside a session directory it creates", async () => {
    const result = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      clock,
      newId: () => sessionId,
    });

    expect(result.file).toBe(join(sessionDir, fileName));
    expect(await readdir(sessionDir)).toEqual([fileName]);
  });

  it("never overwrites an existing file and leaves it byte-identical", async () => {
    const first = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      clock,
      newId: () => sessionId,
    });
    const existing = `${await readFile(first.file, "utf8")}${JSON.stringify({
      type: "message",
    })}\n`;
    await writeFile(first.file, existing);
    const before = await readFile(first.file);

    await expect(
      writeRoutedSessionFile({
        sessionDir,
        workspacePath: workspace,
        clock,
        newId: () => sessionId,
      }),
    ).rejects.toThrow(/EEXIST/);

    expect(await readFile(first.file)).toEqual(before);
    expect(await readdir(sessionDir)).toEqual([fileName]);
  });

  it("returns the header id and a header discovery can parse and round-trip", async () => {
    const result = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      clock,
      newId: () => sessionId,
    });

    const header = JSON.parse(await firstLine(result.file)) as Record<string, unknown>;
    expect(header.type).toBe("session");
    expect(header.id).toBe(result.sessionId);
    expect(result.sessionId).toBe(sessionId);
    expect(header.cwd).toBe(canonicalWorkspace);
    expect(result.header.cwd).toBe(canonicalWorkspace);
  });

  it("fails without leaving a partial file when the session directory is unwritable", async () => {
    const unwritable = join(root, "unwritable");
    await mkdir(unwritable);
    await chmod(unwritable, 0o500);
    try {
      await expect(
        writeRoutedSessionFile({
          sessionDir: unwritable,
          workspacePath: workspace,
          clock,
          newId: () => sessionId,
        }),
      ).rejects.toThrow(/EACCES/);

      expect(await readdir(unwritable)).toEqual([]);
    } finally {
      await chmod(unwritable, 0o700);
    }
  });

  it("never reads or modifies another session file, including the parent", async () => {
    const other = join(sessionDir, "2026-12-11T00-00-00-000Z_other.jsonl");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      other,
      `${sessionHeader({
        id: "other-session",
        cwd: workspace,
        timestamp: "2026-12-11T00:00:00.000Z",
      })}\n`,
    );
    const parent = await writeParent(join(sessionDir, "parent.jsonl"), "parent-session");
    const before = await Promise.all([readFile(other), readFile(parent)]);

    const result = await writeRoutedSessionFile({
      sessionDir,
      workspacePath: workspace,
      parentSessionFile: parent,
      clock,
      newId: () => sessionId,
    });

    const after = await Promise.all([readFile(other), readFile(parent)]);
    expect(after).toEqual(before);
    expect((await readdir(sessionDir)).sort()).toEqual(
      ["2026-12-11T00-00-00-000Z_other.jsonl", fileName, "parent.jsonl"].sort(),
    );
    expect(result.file).toBe(join(sessionDir, fileName));
  });
});
