import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExternalWorktree } from "../../../lib/lifecycle/index.ts";
import { openRegistry, type Registry } from "../../../lib/registry/index.ts";
import { loadManagerData, workspaceStatus } from "../../../lib/tui/index.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { harness, managerData } from "./helpers.ts";

const ODD = `# feature — parser work

## Specs

- S1: parse the file

## Tasks

| ID | Specs | Work | Route | Status |
|---|---|---|---|---|
| T1 | S1 | parse | worker | done |
| T2 | S1 | validate | worker | done |
| T3 | S1 | report | worker | todo |

## Log
`;

let stateDir: string;
let registry: Registry;
let repositoryId: string;
let now: number;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pi-ws-tui-"));
  registry = openRegistry(join(stateDir, "registry.db"));
  repositoryId = registry.repositories.upsert({
    commonDir: join(stateDir, "repo/.git"),
    primaryPath: join(stateDir, "repo"),
  }).id;
  now = 1_000_000;
});

afterEach(async () => {
  registry.close();
  await rm(stateDir, { recursive: true, force: true });
});

interface WorkspaceOptions {
  name?: string;
  provenance?: WorkspaceRecord["provenance"];
  lifecycle?: WorkspaceRecord["lifecycle"];
  namingSource?: WorkspaceRecord["namingSource"];
  odd?: { path: string; content: string | null };
  kind?: WorkspaceRecord["kind"];
  parentWorkspaceId?: string;
}

async function workspace(options: WorkspaceOptions = {}): Promise<WorkspaceRecord> {
  const name = options.name ?? "workspace-1";
  const path = join(stateDir, "worktrees", name.replaceAll("/", "-"));
  await mkdir(path, { recursive: true });
  const created = registry.workspaces.markCreated(
    registry.workspaces.createIntent({
      repositoryId,
      kind: options.kind ?? "root",
      provenance: options.provenance ?? "automatic",
      displayName: name,
      namingSource: options.namingSource ?? "provisional",
      path,
      branch: `workspace/${name}`,
      ...(options.parentWorkspaceId === undefined
        ? {}
        : { parentWorkspaceId: options.parentWorkspaceId }),
    }).id,
    { lifecycle: options.lifecycle ?? "provisional" },
  );
  if (options.odd !== undefined) {
    if (options.odd.content !== null) {
      const file = join(path, options.odd.path);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, options.odd.content, "utf8");
    }
    registry.workspaces.setOdd(created.id, {
      primaryOdd: { path: options.odd.path, aliases: [] },
      activeOdd: options.odd.path,
    });
  }
  return registry.workspaces.get(created.id) ?? created;
}

function associate(sessionId: string, workspaceId: string, cwd: string): void {
  registry.sessions.upsert({ id: sessionId, repositoryId, name: `conversation ${sessionId}` });
  registry.associations.append({ sessionId, workspaceId, cwd });
}

const noExternals = async (): Promise<ExternalWorktree[]> => [];

describe("workspace status classification", () => {
  it("treats a manual unnamed workspace as active and an automatic unnamed one as provisional", async () => {
    const manual = await workspace({ name: "manual-empty", provenance: "manual" });
    const automatic = await workspace({ name: "workspace-a82f", provenance: "automatic" });

    expect(workspaceStatus(manual)).toBe("active");
    expect(workspaceStatus(automatic)).toBe("provisional");
  });

  it("keeps suspended and archived workspaces in their own status", async () => {
    const suspended = await workspace({ name: "paused", lifecycle: "suspended" });
    const archived = await workspace({ name: "old", lifecycle: "archived" });

    expect(workspaceStatus(suspended)).toBe("suspended");
    expect(workspaceStatus(archived)).toBe("archived");
  });
});

describe("manager data loading", () => {
  it("reads real ODD progress once and marks it as current", async () => {
    const identified = await workspace({
      name: "feature-work",
      lifecycle: "active",
      odd: { path: "odd/tasks/feature.md", content: ODD },
    });
    associate("s-1", identified.id, identified.path);

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-1",
      currentWorkspaceId: identified.id,
      now: () => now,
      probeGit: false,
      externalWorktrees: noExternals,
    });

    const row = data.workspaces.find((entry) => entry.id === identified.id);
    expect(row).toBeDefined();
    expect(row?.status).toBe("active");
    expect(row?.odds).toHaveLength(1);
    expect(row?.odds[0]?.path).toBe("odd/tasks/feature.md");
    expect(row?.odds[0]?.progress).toBe("2/3 tasks");
    expect(row?.odds[0]?.source).toBe("current");
    expect(row?.sessionCount).toBe(1);
    expect(row?.sessions[0]?.odd.kind).toBe("current");
    expect(row?.sessions[0]?.odd.text).toContain("2/3 tasks");

    const rendered = harness({
      data: managerData({ ...data, currentWorkspaceId: identified.id }),
    }).render();
    expect(rendered).toMatch(/ODD\s+odd\/tasks\/feature\.md/);
    expect(rendered).toContain("odd/tasks/feature.md 2/3 tasks (current)");
  });

  it("shows unknown instead of fabricated counts when the ODD file is unreadable", async () => {
    const missing = await workspace({
      name: "lost-odd",
      lifecycle: "active",
      odd: { path: "odd/tasks/gone.md", content: null },
    });

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: missing.id,
      now: () => now,
      probeGit: false,
      externalWorktrees: noExternals,
    });

    const row = data.workspaces.find((entry) => entry.id === missing.id);
    expect(row?.odds[0]?.progress).toBe("unknown");
    expect(row?.odds[0]?.source).toBe("unknown");

    const rendered = harness({ data }).render();
    expect(rendered).toContain("odd/tasks/gone.md unknown");
    expect(rendered).not.toContain("0/0");
  });

  it("keeps multiple ODDs distinguishable", async () => {
    const identified = await workspace({
      name: "multi-odd",
      lifecycle: "active",
      odd: { path: "odd/tasks/primary.md", content: ODD },
    });
    const second = `# second\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | done |\n| T2 | todo |\n`;
    const file = join(identified.path, "odd/tasks/secondary.md");
    await writeFile(file, second, "utf8");
    registry.workspaces.setOdd(identified.id, {
      associatedOdds: [{ path: "odd/tasks/secondary.md", aliases: [] }],
    });

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: identified.id,
      now: () => now,
      probeGit: false,
      externalWorktrees: noExternals,
    });

    const row = data.workspaces.find((entry) => entry.id === identified.id);
    expect(row?.odds.map((odd) => odd.path)).toEqual([
      "odd/tasks/primary.md",
      "odd/tasks/secondary.md",
    ]);

    const rendered = harness({ data }).render();
    expect(rendered).toContain("primary.md 2/3 tasks (current)");
    expect(rendered).toContain("secondary.md 1/2 tasks (current)");
  });

  it("reports retained ODD progress for an archived workspace as a historical snapshot", async () => {
    const archived = await workspace({
      name: "archived-work",
      lifecycle: "archived",
      odd: { path: "odd/tasks/old.md", content: ODD },
    });

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: null,
      now: () => now,
      probeGit: false,
      externalWorktrees: noExternals,
    });

    const row = data.workspaces.find((entry) => entry.id === archived.id);
    expect(row?.odds[0]?.source).toBe("historical_snapshot");

    const rendered = harness({ data }).render();
    expect(rendered).toContain("odd/tasks/old.md 2/3 tasks (snapshot)");
    expect(rendered).toContain("Archived / missing (1)");
  });

  it("marks non-current sessions as unknown instead of sharing current progress", async () => {
    const identified = await workspace({
      name: "shared-work",
      lifecycle: "active",
      odd: { path: "odd/tasks/feature.md", content: ODD },
    });
    associate("s-current", identified.id, identified.path);
    associate("s-old", identified.id, identified.path);

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: identified.id,
      now: () => now,
      probeGit: false,
      externalWorktrees: noExternals,
    });

    const row = data.workspaces.find((entry) => entry.id === identified.id);
    const current = row?.sessions.find((session) => session.id === "s-current");
    const old = row?.sessions.find((session) => session.id === "s-old");

    expect(current?.isCurrent).toBe(true);
    expect(current?.odd.kind).toBe("current");
    expect(old?.isCurrent).toBe(false);
    expect(old?.odd.kind).toBe("unknown");
    expect(old?.odd.text).toContain("unknown");
  });

  it("lists managed workspaces without sessions and exposes sessionless external worktrees", async () => {
    const empty = await workspace({ name: "manual-empty", provenance: "manual" });
    const external: ExternalWorktree = {
      repositoryId,
      provenance: "external",
      // Short and fixed: this is rendering data, and the panel truncates a path that does not fit,
      // which would make the assertion below depend on how long the machine's temp directory is.
      path: "/piw/external-sessionless",
      adminDir: "/piw/external-admin",
      branch: "spike",
      head: "0123456",
      detached: false,
    };

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: null,
      now: () => now,
      probeGit: false,
      externalWorktrees: async () => [external],
    });

    const row = data.workspaces.find((entry) => entry.id === empty.id);
    expect(row?.sessionCount).toBe(0);
    expect(row?.sessions).toEqual([]);
    expect(data.externals.map((entry) => entry.path)).toContain(external.path);

    const view = harness({ data: managerData(data) });
    view.input("A");
    const rendered = view.render();
    expect(rendered).toContain(empty.displayName);
    expect(rendered).toContain(external.path);
  });

  it("never includes worker or verify child worktrees", async () => {
    const root = await workspace({ name: "root-work", lifecycle: "active" });
    await workspace({ name: "worker-1", kind: "worker", parentWorkspaceId: root.id });
    await workspace({ name: "verify-1", kind: "verify", parentWorkspaceId: root.id });

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: root.id,
      now: () => now,
      probeGit: false,
      externalWorktrees: noExternals,
    });

    expect(data.workspaces.map((entry) => entry.displayName)).toEqual(["root-work"]);
  });

  it("reports an unavailable manager instead of throwing when the registry is missing", async () => {
    const data = await loadManagerData({
      registry: null,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: null,
      now: () => now,
      probeGit: false,
    });

    expect(data.unavailable).toContain("registry");
    expect(harness({ data }).render()).toContain("registry");
  });

  it("lists only the retained results this repository still has to decide", async () => {
    const root = await workspace({ name: "root-work", lifecycle: "active" });
    const child = await workspace({ name: "worker-1", kind: "worker", parentWorkspaceId: root.id });
    const pending = registry.integrations.create({
      workspaceId: child.id,
      status: "pending",
      delegationId: null,
    });
    registry.integrations.create({ workspaceId: child.id, status: "merged", delegationId: null });

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: null,
      now: () => now,
      probeGit: false,
      externalWorktrees: async () => [],
    });

    expect(data.integrations.map((row) => row.id)).toEqual([pending.id]);
    expect(data.integrations[0]?.status).toBe("pending");
    expect(data.integrations[0]?.childPath).toBe(child.path);
  });
});
