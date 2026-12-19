import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp as mkdtempP, rm as rmP } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireLease,
  openRegistry,
  processStartMarker,
  type Registry,
} from "../../../lib/registry/index.ts";
import { loadManagerData } from "../../../lib/tui/loader.ts";

const NOW = 1_700_000_000_000;
const ODD_MD = "# Panel rows for ODDs\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | todo |\n";

let stateDir: string;
let registry: Registry;
let repositoryId: string;

beforeEach(async () => {
  stateDir = await mkdtempP(join(tmpdir(), "panel-loader-"));
  registry = openRegistry(join(stateDir, "registry.db"));
  repositoryId = registry.repositories.upsert({
    commonDir: join(stateDir, "repo/.git"),
    primaryPath: join(stateDir, "repo"),
  }).id;
});

afterEach(async () => {
  registry.close();
  await rmP(stateDir, { recursive: true, force: true });
});

interface WsOpts {
  name: string;
  kind?: "root" | "worker" | "verify";
  provenance?: "automatic" | "manual" | "external" | "delegated" | "adopted";
  parentWorkspaceId?: string;
  oddPath?: string;
  oddContent?: string | null;
}

function makeWorkspace(opts: WsOpts) {
  const path = join(stateDir, "worktrees", opts.name.replaceAll("/", "-"));
  mkdirSync(path, { recursive: true });
  const created = registry.workspaces.markCreated(
    registry.workspaces.createIntent({
      repositoryId,
      kind: opts.kind ?? "root",
      provenance: opts.provenance ?? "manual",
      displayName: opts.name,
      namingSource: "manual",
      path,
      branch: `workspace/${opts.name}`,
      ...(opts.parentWorkspaceId ? { parentWorkspaceId: opts.parentWorkspaceId } : {}),
    }).id,
    { lifecycle: "active" },
  );
  if (opts.oddPath) {
    if (opts.oddContent) {
      const file = join(path, opts.oddPath);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, opts.oddContent, "utf8");
    }
    registry.workspaces.setOdd(created.id, {
      primaryOdd: { path: opts.oddPath, aliases: [] },
      activeOdd: opts.oddPath,
    });
  }
  return registry.workspaces.get(created.id) ?? created;
}

/** Give a workspace a started associated session so its row is listed (S5). */
function associateNamedSession(workspaceId: string, sessionId: string) {
  registry.sessions.upsert({ id: sessionId, repositoryId, name: `chat ${sessionId}` });
  registry.associations.append({
    sessionId,
    workspaceId,
    cwd: join(stateDir, "worktrees"),
  });
}

async function load(
  agentStatus?: Map<
    string,
    {
      state: "working" | "blocked" | "idle";
      pid: number | null;
      cwd: string;
      taskTitle: string | null;
      sessionId: string | null;
      updatedAt: number;
    }
  >,
) {
  return loadManagerData({
    registry,
    repositoryId,
    sessionId: "session-current",
    currentWorkspaceId: null,
    now: () => NOW,
    probeGit: false,
    ...(agentStatus ? { agentStatus } : { configHome: join(stateDir, "no-agent-status") }),
  });
}

describe("panel loader ODD rows", () => {
  it("labels a root row with its ODD title and keeps the workspace name", async () => {
    const root = makeWorkspace({
      name: "panel-fix",
      oddPath: "odd/tasks/panel-fix.md",
      oddContent: ODD_MD,
    });
    associateNamedSession(root.id, "s-panel-fix");
    const data = await load();
    // The managed row plus the project's own checkout, which is always one row.
    expect(data.workspaces).toHaveLength(2);
    expect(data.workspaces[0]?.workspaceId).toBe(root.id);
    expect(data.workspaces[0]?.oddPath).toBe("odd/tasks/panel-fix.md");
    expect(data.workspaces[0]?.oddTitle).toBe("Panel rows for ODDs");
    expect(data.workspaces[0]?.displayName).toBe("panel-fix");
  });

  it("falls back to the ODD file stem when the title cannot be read", async () => {
    const stem = makeWorkspace({
      name: "stem-ws",
      oddPath: "odd/tasks/some-feature.md",
      oddContent: null,
    });
    associateNamedSession(stem.id, "s-stem");
    const data = await load();
    expect(data.workspaces[0]?.oddTitle).toBe("some-feature");
  });

  it("collapses delegated worker sub-workspaces under their parent row", async () => {
    const root = makeWorkspace({
      name: "panel-fix",
      oddPath: "odd/tasks/panel-fix.md",
      oddContent: ODD_MD,
    });
    makeWorkspace({
      name: "panel-fix--worker",
      kind: "worker",
      provenance: "delegated",
      parentWorkspaceId: root.id,
    });
    makeWorkspace({
      name: "panel-fix--verify",
      kind: "verify",
      provenance: "delegated",
      parentWorkspaceId: root.id,
    });
    associateNamedSession(root.id, "s-panel-fix-2");
    const data = await load();
    // The project's own checkout is a row too; the delegated children are not.
    expect(data.workspaces.map((w) => w.displayName)).toEqual(["panel-fix", "primary checkout"]);
    // Only workers are isolated environments, so only the worker child is counted.
    expect(data.workspaces[0]?.delegationCount).toBe(1);
  });

  it("keeps an adopted workspace without an ODD as its own row with today's label data", async () => {
    const handMade = makeWorkspace({ name: "hand-made", provenance: "adopted" });
    associateNamedSession(handMade.id, "s-hand-made");
    const data = await load();
    expect(data.workspaces).toHaveLength(2);
    expect(data.workspaces[0]?.displayName).toBe("hand-made");
    expect(data.workspaces[0]?.oddTitle ?? null).toBeNull();
    expect(data.workspaces[0]?.delegationCount).toBe(0);
  });

  it("drives the row agent state from agent-status by cwd realpath, idle when absent", async () => {
    const busy = makeWorkspace({ name: "busy-ws" });
    const quiet = makeWorkspace({ name: "quiet-ws" });
    associateNamedSession(busy.id, "s-busy");
    associateNamedSession(quiet.id, "s-quiet");
    const entry = {
      state: "working" as const,
      pid: 123,
      cwd: realpathSync(busy.path),
      taskTitle: null,
      sessionId: null,
      updatedAt: NOW,
    };
    const data = await load(new Map([[realpathSync(busy.path), entry]]));
    const byId = new Map(data.workspaces.map((w) => [w.workspaceId ?? w.id, w]));
    expect(byId.get(busy.id)?.agentState).toBe("working");
    expect(byId.get(quiet.id)?.agentState).toBe("idle");
  });

  it("counts live isolated worker worktrees currently generated under the row", async () => {
    const root = makeWorkspace({
      name: "panel-fix",
      oddPath: "odd/tasks/panel-fix.md",
      oddContent: ODD_MD,
    });
    makeWorkspace({
      name: "panel-fix-worker",
      kind: "worker",
      provenance: "delegated",
      parentWorkspaceId: root.id,
    });
    associateNamedSession(root.id, "s-counted");
    // Archived children and verify children (verify is not isolated) are not counted.
    const archived = makeWorkspace({
      name: "panel-fix-worker-old",
      kind: "worker",
      provenance: "delegated",
      parentWorkspaceId: root.id,
    });
    registry.workspaces.setLifecycle(archived.id, "archived");
    makeWorkspace({
      name: "panel-fix-verify",
      kind: "verify",
      provenance: "delegated",
      parentWorkspaceId: root.id,
    });
    const data = await load(new Map());
    const row = data.workspaces.find((w) => w.workspaceId === root.id);
    expect(row?.delegationCount).toBe(1);
  });

  it("marks a row whose lease holder reports idle as takeover-eligible", async () => {
    const root = makeWorkspace({ name: "held-ws" });
    associateNamedSession(root.id, "s-held");
    acquireLease(
      root.id,
      {
        sessionId: "other-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath: registry.dbPath },
    );
    const entry = {
      state: "idle" as const,
      pid: process.pid,
      cwd: realpathSync(root.path),
      taskTitle: null,
      sessionId: null,
      updatedAt: NOW,
    };
    const data = await load(new Map([[realpathSync(root.path), entry]]));
    const row = data.workspaces.find((w) => w.workspaceId === root.id);
    // A foreign holder is a fact; the row keeps the sentence short and the id out of the detail.
    expect(row?.lease).toBe("another session");
    expect(row?.leaseOwnerSessionId).toBe("other-session");
    expect(row?.takeoverIdle).toBe(true);
  });
});

function writeSessionFile(name: string, lines: readonly string[]): string {
  const dir = join(stateDir, "sessions");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

const sessionHeader = (at: string) =>
  JSON.stringify({ type: "session", version: 3, id: "s", cwd: "/x", timestamp: at });
const userEntry = (at: string, content: string) =>
  JSON.stringify({
    type: "message",
    timestamp: at,
    message: { role: "user", content },
  });

const HEADER_ONLY_AT = "2024-12-03T14:00:00.000Z";
const NOTICE_AT = "2024-12-03T14:01:00.000Z";
const STARTED_AT = "2024-12-03T15:30:00.000Z";
const TITLE = "real question";

function unstartedSessionFiles() {
  return {
    header: writeSessionFile("header.jsonl", [sessionHeader(HEADER_ONLY_AT)]),
    notice: writeSessionFile("notice.jsonl", [
      sessionHeader(HEADER_ONLY_AT),
      userEntry(NOTICE_AT, "pi-workspaces: bound to workspace w"),
    ]),
    started: writeSessionFile("started.jsonl", [
      sessionHeader(HEADER_ONLY_AT),
      userEntry(HEADER_ONLY_AT, TITLE),
      JSON.stringify({
        type: "message",
        timestamp: STARTED_AT,
        message: { role: "assistant", content: "answer" },
      }),
    ]),
  };
}

describe("panel loader session activity and started rows", () => {
  it("drops header-only and notice-only rows under primary and workspace, keeping started sessions", async () => {
    const workspace = makeWorkspace({ name: "session-ws" });
    const files = unstartedSessionFiles();
    registry.sessions.upsert({
      id: "s-header-primary",
      repositoryId,
      file: files.header,
      lastActivityAt: NOW,
    });
    registry.sessions.upsert({
      id: "s-notice-primary",
      repositoryId,
      file: files.notice,
      lastActivityAt: NOW,
    });
    registry.sessions.upsert({
      id: "s-started-primary",
      repositoryId,
      file: files.started,
      lastActivityAt: NOW,
    });
    registry.sessions.upsert({
      id: "s-header-ws",
      repositoryId,
      file: files.header,
      lastActivityAt: NOW,
    });
    registry.associations.append({
      sessionId: "s-header-ws",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    registry.sessions.upsert({
      id: "s-notice-ws",
      repositoryId,
      file: files.notice,
      lastActivityAt: NOW,
    });
    registry.associations.append({
      sessionId: "s-notice-ws",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });
    registry.sessions.upsert({
      id: "s-started-ws",
      repositoryId,
      file: files.started,
      lastActivityAt: NOW,
    });
    registry.associations.append({
      sessionId: "s-started-ws",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });

    const data = await load();
    const primary = data.workspaces.find((row) => row.isPrimaryCheckout === true);
    expect(primary?.sessions.map((session) => session.id)).toEqual(["s-started-primary"]);
    expect(primary?.sessionCount).toBe(1);
    expect(primary?.sessions[0]).toMatchObject({
      name: TITLE,
      lastActivityAt: Date.parse(STARTED_AT),
    });
    const row = data.workspaces.find((workspaceRow) => workspaceRow.id === workspace.id);
    expect(row?.sessions.map((session) => session.id)).toEqual(["s-started-ws"]);
    expect(row?.sessionCount).toBe(1);
    expect(row?.sessions[0]).toMatchObject({
      name: TITLE,
      lastActivityAt: Date.parse(STARTED_AT),
    });
  });

  it("shows a workspace row's latest started session activity, not its touch time", async () => {
    const workspace = makeWorkspace({ name: "activity-ws" });
    const workspaceTime = 1_600_000_000_000;
    registry.workspaces.touch(workspace.id, workspaceTime);
    const older = writeSessionFile("older.jsonl", [
      sessionHeader(HEADER_ONLY_AT),
      userEntry("2024-12-03T14:01:00.000Z", "older question"),
    ]);
    const newest = writeSessionFile("newest.jsonl", [
      sessionHeader(HEADER_ONLY_AT),
      userEntry("2024-12-04T09:00:00.000Z", "newest question"),
    ]);
    for (const [id, file] of [
      ["s-older", older],
      ["s-newest", newest],
    ] as const) {
      registry.sessions.upsert({ id, repositoryId, file, lastActivityAt: NOW });
      registry.associations.append({
        sessionId: id,
        workspaceId: workspace.id,
        cwd: workspace.path,
      });
    }

    const data = await load();
    const row = data.workspaces.find((workspaceRow) => workspaceRow.id === workspace.id);
    expect(row?.sessions.map((session) => session.id)).toEqual(["s-newest", "s-older"]);
    expect(row?.lastActivityAt).toBe(Date.parse("2024-12-04T09:00:00.000Z"));
  });

  it("hides the workspace row when no started sessions remain (S5)", async () => {
    const workspace = makeWorkspace({ name: "empty-activity-ws" });
    const workspaceTime = 1_600_000_000_000;
    registry.workspaces.touch(workspace.id, workspaceTime);
    const header = writeSessionFile("only-header.jsonl", [sessionHeader(HEADER_ONLY_AT)]);
    registry.sessions.upsert({ id: "s-only-header", repositoryId, file: header });
    registry.associations.append({
      sessionId: "s-only-header",
      workspaceId: workspace.id,
      cwd: workspace.path,
    });

    const data = await load();
    const row = data.workspaces.find((workspaceRow) => workspaceRow.workspaceId === workspace.id);
    expect(row).toBeUndefined();
  });
});
