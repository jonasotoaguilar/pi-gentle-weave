import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionTitle } from "../../../lib/session/title.ts";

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
