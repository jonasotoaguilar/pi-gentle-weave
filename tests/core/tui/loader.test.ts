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
    const data = await load();
    // The managed row plus the project's own checkout, which is always one row.
    expect(data.workspaces).toHaveLength(2);
    expect(data.workspaces[0]?.id).toBe(root.id);
    expect(data.workspaces[0]?.oddTitle).toBe("Panel rows for ODDs");
    expect(data.workspaces[0]?.displayName).toBe("panel-fix");
  });

  it("falls back to the ODD file stem when the title cannot be read", async () => {
    makeWorkspace({ name: "stem-ws", oddPath: "odd/tasks/some-feature.md", oddContent: null });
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
    const data = await load();
    // The project's own checkout is a row too; the delegated children are not.
    expect(data.workspaces.map((w) => w.displayName)).toEqual(["panel-fix", "primary checkout"]);
    // Only workers are isolated environments, so only the worker child is counted.
    expect(data.workspaces[0]?.delegationCount).toBe(1);
  });

  it("keeps an adopted workspace without an ODD as its own row with today's label data", async () => {
    makeWorkspace({ name: "hand-made", provenance: "adopted" });
    const data = await load();
    expect(data.workspaces).toHaveLength(2);
    expect(data.workspaces[0]?.displayName).toBe("hand-made");
    expect(data.workspaces[0]?.oddTitle ?? null).toBeNull();
    expect(data.workspaces[0]?.delegationCount).toBe(0);
  });

  it("drives the row agent state from agent-status by cwd realpath, idle when absent", async () => {
    const busy = makeWorkspace({ name: "busy-ws" });
    const quiet = makeWorkspace({ name: "quiet-ws" });
    const entry = {
      state: "working" as const,
      pid: 123,
      cwd: realpathSync(busy.path),
      taskTitle: null,
      sessionId: null,
      updatedAt: NOW,
    };
    const data = await load(new Map([[realpathSync(busy.path), entry]]));
    const byId = new Map(data.workspaces.map((w) => [w.id, w]));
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
    const row = data.workspaces.find((w) => w.id === root.id);
    expect(row?.delegationCount).toBe(1);
  });

  it("marks a row whose lease holder reports idle as takeover-eligible", async () => {
    const root = makeWorkspace({ name: "held-ws" });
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
    const row = data.workspaces.find((w) => w.id === root.id);
    // A foreign holder is a fact; the row keeps the sentence short and the id out of the detail.
    expect(row?.lease).toBe("another session");
    expect(row?.leaseOwnerSessionId).toBe("other-session");
    expect(row?.takeoverIdle).toBe(true);
  });
});
