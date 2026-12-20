import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSessionFacts, sessionTitle } from "../../../lib/session/title.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-ws-title-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const header = JSON.stringify({ type: "session", version: 3, id: "s", cwd: "/x" });
const user = (content: unknown) =>
  JSON.stringify({ type: "message", message: { role: "user", content } });

async function session(...lines: string[]): Promise<string> {
  const file = join(dir, "s.jsonl");
  await writeFile(file, `${[header, ...lines].join("\n")}\n`);
  return file;
}

describe("sessionTitle", () => {
  it("uses the first user message, whether the content is text or parts", async () => {
    expect(sessionTitle(await session(user("recuerdas en que quedamos?")))).toBe(
      "recuerdas en que quedamos?",
    );
    expect(sessionTitle(await session(user([{ type: "text", text: "fix   the\nparser" }])))).toBe(
      "fix the parser",
    );
  });

  it("prefers the latest session_info name and lets null clear it", async () => {
    const named = await session(
      user("first words"),
      JSON.stringify({ type: "session_info", name: "parser work" }),
    );
    expect(sessionTitle(named)).toBe("parser work");
    const cleared = await session(
      user("first words"),
      JSON.stringify({ type: "session_info", name: "parser work" }),
      JSON.stringify({ type: "session_info", name: null }),
    );
    expect(sessionTitle(cleared)).toBe("first words");
  });

  it("never titles a conversation with a pi-workspaces notice", async () => {
    const file = await session(
      user("Warning: pi-workspaces: this session started in the protected primary checkout"),
      user("pi-workspaces: bound to workspace w"),
      user("the real question"),
    );
    expect(sessionTitle(file)).toBe("the real question");
  });

  it("cuts a long message and returns null when there is nothing to show", async () => {
    const title = sessionTitle(await session(user("x".repeat(100)))) ?? "";
    expect(title).toHaveLength(60);
    expect(title.endsWith("…")).toBe(true);
    expect(sessionTitle(await session())).toBeNull();
    expect(sessionTitle(join(dir, "missing.jsonl"))).toBeNull();
    expect(sessionTitle(null)).toBeNull();
  });
});

describe("readSessionFacts", () => {
  const at = (iso: string) => ({ timestamp: iso });
  const headerAt = (timestamp: string) =>
    JSON.stringify({ type: "session", version: 3, id: "s", cwd: "/x", timestamp });
  const write = async (...lines: string[]): Promise<string> => {
    const file = join(dir, `facts-${Math.random().toString(36).slice(2)}.jsonl`);
    await writeFile(file, `${lines.join("\n")}\n`);
    return file;
  };

  it("marks a header-only session as not started", async () => {
    const file = await write(headerAt("2024-12-03T14:00:00.000Z"));
    const facts = await readSessionFacts(file);
    expect(facts).toMatchObject({
      started: false,
      name: null,
      title: null,
      lastActivityAt: Date.parse("2024-12-03T14:00:00.000Z"),
    });
  });

  it("marks a notice-only session as not started", async () => {
    const file = await write(
      headerAt("2024-12-03T14:00:00.000Z"),
      JSON.stringify({
        type: "message",
        ...at("2024-12-03T14:01:00.000Z"),
        message: { role: "user", content: "pi-workspaces: bound to workspace w" },
      }),
      JSON.stringify({
        type: "custom_message",
        customType: "pi-workspaces.odd-worktree",
        ...at("2024-12-03T14:02:00.000Z"),
      }),
    );
    const facts = await readSessionFacts(file);
    expect(facts?.started).toBe(false);
    expect(facts?.title).toBeNull();
    expect(facts?.lastActivityAt).toBe(Date.parse("2024-12-03T14:02:00.000Z"));
  });

  it("reports a started session title and latest entry timestamp", async () => {
    const file = await write(
      headerAt("2024-12-03T14:00:00.000Z"),
      JSON.stringify({
        type: "message",
        ...at("2024-12-03T14:01:00.000Z"),
        message: { role: "user", content: "real question" },
      }),
      JSON.stringify({
        type: "message",
        ...at("2024-12-03T15:30:00.000Z"),
        message: { role: "assistant", content: "answer" },
      }),
    );
    const facts = await readSessionFacts(file);
    expect(facts).toMatchObject({
      started: true,
      name: null,
      title: "real question",
      lastActivityAt: Date.parse("2024-12-03T15:30:00.000Z"),
    });
  });

  it("reads the latest session_info name and activity from the tail of a large session", async () => {
    const filler = JSON.stringify({
      type: "message",
      ...at("2024-12-03T14:05:00.000Z"),
      message: { role: "assistant", content: "x".repeat(1024) },
    });
    const lines = [
      headerAt("2024-12-03T14:00:00.000Z"),
      JSON.stringify({
        type: "message",
        ...at("2024-12-03T14:01:00.000Z"),
        message: { role: "user", content: "first words" },
      }),
      ...Array.from({ length: 400 }, () => filler),
      JSON.stringify({
        type: "session_info",
        name: "renamed late",
        ...at("2025-01-01T10:00:00.000Z"),
      }),
    ];
    const file = await write(...lines);
    const facts = await readSessionFacts(file);
    expect(facts).toMatchObject({
      started: true,
      name: "renamed late",
      title: "renamed late",
      lastActivityAt: Date.parse("2025-01-01T10:00:00.000Z"),
    });
  });

  it("returns null for a missing file or a null path", async () => {
    expect(await readSessionFacts(join(dir, "gone.jsonl"))).toBeNull();
    expect(await readSessionFacts(null)).toBeNull();
  });

  // A filler entry of roughly `bytes` so generated files pass the 64KB head/tail windows.
  function filler(bytes: number, timestamp: string, role = "assistant"): string {
    const entry = (content: string) =>
      JSON.stringify({
        type: "message",
        timestamp,
        message: { role, content },
      });
    const line = entry("x".repeat(1024));
    const count = Math.max(1, Math.ceil(bytes / line.length));
    return Array.from({ length: count }, () => line).join("\n");
  }

  const userAt = (timestamp: string, content: string) =>
    JSON.stringify({
      type: "message",
      timestamp,
      message: { role: "user", content },
    });

  it("finds the first user message, the mid-file rename and the latest timestamp outside the head and tail windows", async () => {
    // >64KB of setup/tool entries, then the first user turn, then >64KB more, then a rename
    // whose timestamp is the latest in the file, then >64KB of tail entries with older stamps.
    const lines = [
      headerAt("2024-12-03T14:00:00.000Z"),
      filler(80 * 1024, "2024-12-03T14:05:00.000Z", "tool"),
      userAt("2024-12-03T14:10:00.000Z", "the middle question"),
      filler(80 * 1024, "2024-12-03T14:20:00.000Z"),
      JSON.stringify({
        type: "session_info",
        name: "middle rename",
        timestamp: "2025-06-01T10:00:00.000Z",
      }),
      filler(80 * 1024, "2024-12-03T15:00:00.000Z"),
      userAt("2024-12-03T16:00:00.000Z", "a later question"),
    ];
    const file = await write(...lines);
    const facts = await readSessionFacts(file);
    expect(facts).toMatchObject({
      started: true,
      name: "middle rename",
      title: "middle rename",
      lastActivityAt: Date.parse("2025-06-01T10:00:00.000Z"),
    });
    expect(sessionTitle(file)).toBe("middle rename");
  });

  it("derives the title from a first user message sitting near byte 200KB", async () => {
    const lines = [
      headerAt("2024-12-03T14:00:00.000Z"),
      filler(210 * 1024, "2024-12-03T14:05:00.000Z"),
      userAt("2024-12-03T14:06:00.000Z", "prompt buried at two hundred kilobytes"),
      filler(80 * 1024, "2024-12-03T14:07:00.000Z"),
    ];
    const file = await write(...lines);
    const facts = await readSessionFacts(file);
    expect(facts?.started).toBe(true);
    expect(facts?.title).toBe("prompt buried at two hundred kilobytes");
    expect(facts?.name).toBeNull();
  });

  it("stays not started for a large file with only setup and tool entries", async () => {
    const lines = [
      headerAt("2024-12-03T14:00:00.000Z"),
      JSON.stringify({ type: "model_change", modelId: "m", timestamp: "2024-12-03T14:01:00.000Z" }),
      filler(160 * 1024, "2024-12-03T14:05:00.000Z", "tool"),
      JSON.stringify({
        type: "custom",
        customType: "setup",
        timestamp: "2024-12-03T14:06:00.000Z",
      }),
    ];
    const file = await write(...lines);
    const facts = await readSessionFacts(file);
    expect(facts?.started).toBe(false);
    expect(facts?.title).toBeNull();
    expect(facts?.name).toBeNull();
  });

  it("never titles a session from non-user tool or assistant entries", async () => {
    const lines = [
      headerAt("2024-12-03T14:00:00.000Z"),
      filler(80 * 1024, "2024-12-03T14:05:00.000Z", "tool"),
      userAt("2024-12-03T14:06:00.000Z", "the actual user ask"),
      filler(80 * 1024, "2024-12-03T14:07:00.000Z"),
    ];
    const facts = await readSessionFacts(await write(...lines));
    expect(facts?.title).toBe("the actual user ask");
  });
});
