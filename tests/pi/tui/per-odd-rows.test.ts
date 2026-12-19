import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRegistry, type Registry } from "../../../lib/registry/index.ts";
import { loadManagerData } from "../../../lib/tui/index.ts";
import { frameTitle } from "../../../lib/tui/view.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { harness, managerData, workspaceRow } from "./helpers.ts";

const DONE = `# Done doc\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | done |\n| T2 | done |\n`;
const PROGRESS = `# Progress doc\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | done |\n| T2 | todo |\n| T3 | todo |\n`;

let stateDir: string;
let registry: Registry;
let repositoryId: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pi-ws-per-odd-"));
  registry = openRegistry(join(stateDir, "registry.db"));
  repositoryId = registry.repositories.upsert({
    commonDir: join(stateDir, "repo/.git"),
    primaryPath: join(stateDir, "repo"),
  }).id;
});

afterEach(async () => {
  registry.close();
  await rm(stateDir, { recursive: true, force: true });
});

async function makeWorkspace(name: string, registered?: string): Promise<WorkspaceRecord> {
  const path = join(stateDir, "worktrees", name);
  await mkdir(join(path, "odd/tasks"), { recursive: true });
  const created = registry.workspaces.markCreated(
    registry.workspaces.createIntent({
      repositoryId,
      kind: "root",
      provenance: "manual",
      displayName: name,
      namingSource: "manual",
      path,
      branch: `workspace/${name}`,
    }).id,
    { lifecycle: "active" },
  );
  if (registered !== undefined) {
    registry.workspaces.setOdd(created.id, {
      primaryOdd: { path: registered, aliases: [] },
      activeOdd: registered,
    });
  }
  return registry.workspaces.get(created.id) ?? created;
}

async function writeOdd(ws: WorkspaceRecord, name: string, content: string): Promise<void> {
  await writeFile(join(ws.path, "odd/tasks", `${name}.md`), content, "utf8");
}

function associateWithOdd(
  sessionId: string,
  ws: WorkspaceRecord,
  oddPath?: string,
  file: string | null = null,
): void {
  registry.sessions.upsert({ id: sessionId, repositoryId, name: `chat ${sessionId}`, file });
  registry.associations.append({ sessionId, workspaceId: ws.id, cwd: ws.path });
  if (oddPath !== undefined)
    registry.sessionOdds.record({ sessionId, workspaceId: ws.id, oddPath });
}

async function load(currentWorkspaceId: string | null, sessionId = "s-current") {
  return loadManagerData({
    registry,
    repositoryId,
    sessionId,
    currentWorkspaceId,
    now: () => 1_700_000_000_000,
    probeGit: false,
    configHome: join(stateDir, "no-agent-status"),
  });
}

describe("per-ODD Workspaces rows (S2/S5 inverted: zero-session rows hidden)", () => {
  it("expands one worktree with 6 ODD documents into 6 rows sharing workspaceId/path with distinct oddPath", async () => {
    const ws = await makeWorkspace("six-odd", "odd/tasks/doc-1.md");
    for (let i = 1; i <= 6; i += 1) await writeOdd(ws, `doc-${i}`, i === 1 ? DONE : PROGRESS);
    // The same session worked on all six ODDs of the worktree.
    associateWithOdd("s-current", ws, "odd/tasks/doc-1.md");
    for (let i = 2; i <= 6; i += 1)
      registry.sessionOdds.record({
        sessionId: "s-current",
        workspaceId: ws.id,
        oddPath: `odd/tasks/doc-${i}.md`,
      });

    const data = await load(null);
    const rows = data.workspaces.filter((row) => row.workspaceId === ws.id);
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((row) => row.oddPath)).size).toBe(6);
    expect(new Set(rows.map((row) => row.id)).size).toBe(6);
    expect(rows.every((row) => row.path === ws.path)).toBe(true);
    expect(rows.every((row) => row.odds.length === 1)).toBe(true);
    // Document titles name each row.
    expect(rows.map((row) => row.label ?? row.oddTitle)).toContain("Done doc");
  });

  it("computes tags and counters per document, not per worktree", async () => {
    const ws = await makeWorkspace("tagged", "odd/tasks/done.md");
    await writeOdd(ws, "done", DONE);
    await writeOdd(ws, "progress", PROGRESS);
    associateWithOdd("s-1", ws, "odd/tasks/done.md");
    registry.sessionOdds.record({
      sessionId: "s-1",
      workspaceId: ws.id,
      oddPath: "odd/tasks/progress.md",
    });

    const data = await load(null);
    const rows = data.workspaces.filter((row) => row.workspaceId === ws.id);
    const done = rows.find((row) => row.oddPath === "odd/tasks/done.md");
    const progress = rows.find((row) => row.oddPath === "odd/tasks/progress.md");
    expect(done?.tags?.finished).toBe(true);
    expect(done?.odds[0]?.progress).toBe("2/2 tasks");
    expect(progress?.tags?.finished).toBe(false);
    expect(progress?.tags?.active).toBe(true);
    expect(progress?.odds[0]?.progress).toBe("1/3 tasks");
  });

  it("attributes sessions per ODD and hides zero-session ODD rows (S5)", async () => {
    const ws = await makeWorkspace("attributed", "odd/tasks/a.md");
    await writeOdd(ws, "a", PROGRESS);
    await writeOdd(ws, "b", PROGRESS);
    await writeOdd(ws, "c", PROGRESS);
    associateWithOdd("s-a", ws, "odd/tasks/a.md");
    associateWithOdd("s-b", ws, "odd/tasks/b.md");

    const data = await load(null, "s-none");
    const rows = data.workspaces.filter((row) => row.workspaceId === ws.id);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.oddPath?.endsWith("a.md"))?.sessions.map((s) => s.id)).toEqual([
      "s-a",
    ]);
    expect(rows.find((r) => r.oddPath?.endsWith("b.md"))?.sessions.map((s) => s.id)).toEqual([
      "s-b",
    ]);
    const c = rows.find((r) => r.oddPath?.endsWith("c.md"));
    expect(c).toBeUndefined();
  });

  it("regression S5: deleting the only session of an ODD removes its row", async () => {
    const ws = await makeWorkspace("skill-registry-like", "odd/tasks/only.md");
    await writeOdd(ws, "only", PROGRESS);
    associateWithOdd("s-only", ws, "odd/tasks/only.md");
    registry.sessions.removeMany(["s-only"]);

    const data = await load(null, "s-none");
    const row = data.workspaces.find((r) => r.workspaceId === ws.id);
    expect(row).toBeUndefined();
    // Registry record remains; only the panel row is gone.
    expect(registry.workspaces.get(ws.id)).not.toBeNull();
    const rendered = harness({ data: managerData(data) }).render();
    expect(rendered).toContain("ODD Workspaces");
    expect(rendered).not.toContain("only.md");
  });

  it("derives ODD attribution from session history when no session_odds touch exists", async () => {
    const ws = await makeWorkspace("history-ws", "odd/tasks/hist.md");
    await writeOdd(ws, "hist", PROGRESS);
    await writeOdd(ws, "other", PROGRESS);
    const file = join(stateDir, "hist-session.jsonl");
    const lines = [
      JSON.stringify({
        type: "session",
        id: "s-hist",
        cwd: ws.path,
        timestamp: "2024-12-03T14:00:00.000Z",
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2024-12-03T14:01:00.000Z",
        message: { role: "user", content: "work on the hist odd" },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2024-12-03T14:02:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call-1",
              name: "write",
              arguments: { path: "odd/tasks/hist.md" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2024-12-03T14:03:00.000Z",
        message: { role: "toolResult", toolCallId: "call-1", isError: false, content: "ok" },
      }),
    ];
    await writeFile(file, `${lines.join("\n")}\n`, "utf8");
    associateWithOdd("s-hist", ws, undefined, file);

    const data = await load(null, "s-none");
    const rows = data.workspaces.filter((row) => row.workspaceId === ws.id);
    expect(rows.find((r) => r.oddPath?.endsWith("hist.md"))?.sessions.map((s) => s.id)).toEqual([
      "s-hist",
    ]);
    expect(rows.find((r) => r.oddPath?.endsWith("other.md"))).toBeUndefined();
  });

  it("marks the current session's ODD row current, first in its group, and focuses it", async () => {
    const ws = await makeWorkspace("current-ws", "odd/tasks/first.md");
    await writeOdd(ws, "first", PROGRESS);
    await writeOdd(ws, "second", PROGRESS);
    associateWithOdd("s-current", ws, "odd/tasks/second.md");

    const data = await load(ws.id, "s-current");
    const rows = data.workspaces.filter((row) => row.workspaceId === ws.id);
    expect(rows[0]?.oddPath).toBe("odd/tasks/second.md");
    expect(rows[0]?.isCurrent).toBe(true);
    expect(rows[0]?.sessions.map((s) => s.id)).toEqual(["s-current"]);
    expect(rows[0]?.sessions[0]?.isCurrent).toBe(true);

    const view = harness({ data: managerData({ ...data, currentWorkspaceId: ws.id }) });
    // startIndex focus: detail shows the current row's ODD.
    expect(view.render()).toContain("odd/tasks/second.md");
  });

  it("uses activeOdd for row-level current when the current session has no attribution yet", async () => {
    const ws = await makeWorkspace("active-fallback", "odd/tasks/active.md");
    await writeOdd(ws, "active", PROGRESS);
    await writeOdd(ws, "other", PROGRESS);
    associateWithOdd("s-current", ws);

    const data = await load(ws.id, "s-current");
    const rows = data.workspaces.filter((row) => row.workspaceId === ws.id);
    const active = rows.find((r) => r.oddPath === "odd/tasks/active.md");
    expect(active?.isCurrent).toBe(true);
  });

  it("hides a no-ODD workspace with zero sessions, shows it once it has one (S5)", async () => {
    const ws = await makeWorkspace("plain-ws");
    let data = await load(null, "s-none");
    expect(data.workspaces.filter((row) => row.workspaceId === ws.id)).toHaveLength(0);
    associateWithOdd("s-plain", ws);
    data = await load(null, "s-none");
    const rows = data.workspaces.filter((row) => row.workspaceId === ws.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.oddPath ?? null).toBeNull();
    expect(rows[0]?.sessionCount).toBe(1);
  });
});

describe("per-ODD rows in component/actions/view (S1/S4)", () => {
  it("titles the panel ODD Workspaces", () => {
    expect(frameTitle().title).toBe("ODD Workspaces");
    const rendered = harness({
      data: managerData({ workspaces: [workspaceRow({ displayName: "plain" })] }),
    }).render();
    expect(rendered).toContain("ODD Workspaces");
  });

  it("o opens the focused row's oddPath, never another ODD of the worktree", async () => {
    const base = workspaceRow({
      id: "ws-real#odd/tasks/a.md",
      workspaceId: "ws-real",
      displayName: "shared-work",
      oddPath: "odd/tasks/a.md",
      oddTitle: "Doc A",
      label: "Doc A",
      odds: [{ path: "odd/tasks/a.md", progress: "1/2 tasks", source: "current" }],
    });
    const second = workspaceRow({
      ...base,
      id: "ws-real#odd/tasks/b.md",
      oddPath: "odd/tasks/b.md",
      oddTitle: "Doc B",
      label: "Doc B",
      odds: [{ path: "odd/tasks/b.md", progress: "0/2 tasks", source: "current" }],
    });
    const view = harness({
      data: managerData({ workspaces: [base, second] }),
      initial: { workspaceIndex: 1 },
    });
    expect(view.render()).toContain("Doc A");
    expect(view.render()).toContain("Doc B");
    view.input("o");
    await view.settle();
    expect(view.calls).toContain("openOdd:odd/tasks/b.md");
    expect(view.calls).not.toContain("openOdd:odd/tasks/a.md");
  });

  it("restore on a closed per-ODD row targets the real workspaceId", async () => {
    const closed = workspaceRow({
      id: "ws-real#odd/tasks/a.md",
      workspaceId: "ws-real",
      displayName: "closed-shared",
      oddPath: "odd/tasks/a.md",
      label: "Doc A",
      closed: true,
      directoryExists: false,
      odds: [{ path: "odd/tasks/a.md", progress: "unknown", source: "unknown" }],
    });
    const view = harness({
      data: managerData({ workspaces: [closed] }),
      initial: { tagFilter: "unfinished" },
    });
    expect(view.render()).toContain("○ unfinished");
    view.input("\r");
    await view.settle();
    view.input("\r");
    await view.settle();
    expect(view.calls).toContain("restoreWorkspace:ws-real");
  });

  it("close/delete preview on a per-ODD row targets the real workspaceId (cleanup only-list)", async () => {
    const row = workspaceRow({
      id: "ws-real#odd/tasks/a.md",
      workspaceId: "ws-real",
      displayName: "shared-open",
      oddPath: "odd/tasks/a.md",
      label: "Doc A",
    });
    const view = harness({ data: managerData({ workspaces: [row] }) });
    view.input("x");
    await view.settle();
    expect(view.calls).toContain("previewWorktreeRemoval:ws-real");
  });

  it("candidates of the parent workspaceId show on its per-ODD row", async () => {
    const row = workspaceRow({
      id: "ws-real#odd/tasks/a.md",
      workspaceId: "ws-real",
      displayName: "shared-work",
      oddPath: "odd/tasks/a.md",
      label: "Doc A",
      odds: [{ path: "odd/tasks/a.md", progress: "1/2 tasks", source: "current" }],
    });
    const data = managerData({
      workspaces: [row],
      integrations: [
        {
          id: "int-1",
          status: "pending",
          role: "worker",
          parentWorkspaceId: "ws-real",
          workspaceName: "shared-work",
          childPath: "/tmp/child-1",
        },
      ],
    });
    const view = harness({ data });
    view.input("\t");
    await view.settle();
    expect(view.render()).toContain("candidate");
  });
});
