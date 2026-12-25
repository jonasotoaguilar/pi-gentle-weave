import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentStatusByCwd,
  listAgentStatusEntries,
  readAgentStatus,
  resolveAgentStatusConfigHome,
} from "../../lib/agent-status.ts";

const NOW = 1_700_000_000_000;
let home: string;
let cwd: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-status-home-"));
  cwd = await mkdtemp(join(tmpdir(), "agent-status-cwd-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

async function statusFile(name: string, body: unknown): Promise<void> {
  await mkdir(join(home, "agent-status"), { recursive: true });
  await writeFile(
    join(home, "agent-status", name),
    typeof body === "string" ? body : JSON.stringify(body),
    "utf8",
  );
}

describe("listAgentStatusEntries", () => {
  it("keeps one entry per file, so two sessions on the same cwd both survive", async () => {
    await statusFile("a.json", {
      state: "working",
      pid: 10,
      cwd,
      session: "session-a",
      updatedAt: new Date(NOW).toISOString(),
    });
    await statusFile("b.json", {
      state: "idle",
      pid: 11,
      cwd,
      session: "session-b",
      updatedAt: new Date(NOW + 1).toISOString(),
    });

    const entries = listAgentStatusEntries({ configHome: home, now: NOW + 100 });

    expect(entries.map((entry) => entry.sessionId).sort()).toEqual(["session-a", "session-b"]);
    // The cwd-keyed map still keeps one per cwd, as workspace state wants.
    expect(readAgentStatus({ configHome: home, now: NOW + 100 }).get(cwd)?.sessionId).toBe(
      "session-b",
    );
  });
});

describe("agentStatusByCwd", () => {
  it("keys scanned entries by cwd, keeping the newest entry per cwd", async () => {
    await statusFile("a.json", {
      state: "working",
      pid: 10,
      cwd,
      session: "session-a",
      updatedAt: new Date(NOW).toISOString(),
    });
    await statusFile("b.json", {
      state: "idle",
      pid: 11,
      cwd,
      session: "session-b",
      updatedAt: new Date(NOW + 1).toISOString(),
    });

    const entries = listAgentStatusEntries({ configHome: home, now: NOW + 100 });
    const byCwd = agentStatusByCwd(entries);

    expect(byCwd.size).toBe(1);
    expect(byCwd.get(cwd)?.sessionId).toBe("session-b");
    // Keying the same scanned entries must match the cwd-keyed read.
    expect(byCwd).toEqual(readAgentStatus({ configHome: home, now: NOW + 100 }));
  });
});

describe("readAgentStatus", () => {
  it("parses status files grouped by cwd realpath", async () => {
    await statusFile("a.json", {
      state: "working",
      pid: 42,
      cwd,
      task: { title: "Write the panel" },
      updatedAt: new Date(NOW - 1_000).toISOString(),
    });
    const other = await mkdtemp(join(tmpdir(), "agent-status-cwd2-"));
    try {
      await statusFile("b.json", {
        state: "blocked",
        pid: 43,
        cwd: other,
        updatedAt: new Date(NOW - 2_000).toISOString(),
      });
      const map = readAgentStatus({ configHome: home, now: NOW });
      expect(map.size).toBe(2);
      expect(map.get(cwd)?.state).toBe("working");
      expect(map.get(cwd)?.taskTitle).toBe("Write the panel");
      expect(map.get(other)?.state).toBe("blocked");
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("reads a stale file as idle", async () => {
    await statusFile("a.json", {
      state: "working",
      pid: 42,
      cwd,
      updatedAt: new Date(NOW - 60_000).toISOString(),
    });
    const map = readAgentStatus({ configHome: home, now: NOW });
    expect(map.get(cwd)?.state).toBe("idle");
  });

  it("keeps a fresh file at its reported state with a custom stale window", async () => {
    await statusFile("a.json", {
      state: "blocked",
      pid: 42,
      cwd,
      updatedAt: new Date(NOW - 60_000).toISOString(),
    });
    const map = readAgentStatus({ configHome: home, now: NOW, staleAfterMs: 120_000 });
    expect(map.get(cwd)?.state).toBe("blocked");
  });

  it("treats a missing directory as an empty map and never throws", () => {
    expect(readAgentStatus({ configHome: join(home, "absent"), now: NOW }).size).toBe(0);
  });

  it("skips corrupt and malformed files", async () => {
    await mkdir(join(home, "agent-status"), { recursive: true });
    await writeFile(join(home, "agent-status", "broken.json"), "{not json", "utf8");
    await statusFile("wrong-shape.json", { state: "running", cwd, updatedAt: "soon" });
    await statusFile("no-cwd.json", {
      state: "working",
      pid: 1,
      updatedAt: new Date(NOW).toISOString(),
    });
    await statusFile("good.json", {
      state: "idle",
      pid: 7,
      cwd,
      updatedAt: new Date(NOW).toISOString(),
    });
    const map = readAgentStatus({ configHome: home, now: NOW });
    expect(map.size).toBe(1);
    expect(map.get(cwd)?.state).toBe("idle");
  });

  it("resolves the config home by precedence", () => {
    expect(
      resolveAgentStatusConfigHome(undefined, {
        GENTLE_PI_CONFIG_HOME: "/pi-home",
        GENTLE_SHELL_CONFIG_HOME: "/shell-home",
      }),
    ).toBe("/pi-home");
    expect(
      resolveAgentStatusConfigHome(undefined, { GENTLE_SHELL_CONFIG_HOME: "/shell-home" }),
    ).toBe("/shell-home");
    expect(resolveAgentStatusConfigHome(undefined, {}, "/home/user")).toBe(
      "/home/user/.pi/gentle-ai",
    );
    expect(resolveAgentStatusConfigHome("/explicit", { GENTLE_PI_CONFIG_HOME: "/pi-home" })).toBe(
      "/explicit",
    );
  });
});
