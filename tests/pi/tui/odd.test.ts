import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { oddTaskCounterForContent, workspaceTags } from "../../../lib/odd/index.ts";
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
      namingSource: options.namingSource ?? "manual",
      path,
      branch: `workspace/${name}`,
      ...(options.parentWorkspaceId === undefined
        ? {}
        : { parentWorkspaceId: options.parentWorkspaceId }),
    }).id,
    { lifecycle: options.lifecycle ?? "active" },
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

describe("workspace status classification", () => {
  it("shows a live workspace as active however it was created", async () => {
    const manual = await workspace({ name: "manual-empty", provenance: "manual" });
    const automatic = await workspace({ name: "workspace-a82f", provenance: "automatic" });

    expect(workspaceStatus(manual)).toBe("active");
    expect(workspaceStatus(automatic)).toBe("active");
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
    });

    const row = data.workspaces.find((entry) => entry.workspaceId === identified.id);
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
    expect(rendered).not.toContain("(current)");
    expect(rendered).toMatch(/tasks\s+2\/3/);
  });

  it("shows the same shared counter as /odd for valid, empty and zero-task documents", async () => {
    const cases = [
      {
        name: "shared-valid",
        content: "# F\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | done |\n",
        expected: "1/1",
      },
      {
        name: "shared-empty",
        content: "# F\n\n## Tasks\n\n| ID | Status |\n|---|---|\n",
        expected: "0/0",
      },
      {
        name: "shared-garbled",
        content: "# F\n\n## Tasks\n\n| ID | Specs | Work |\n|---|---|---|\n| T1 | S1 | Work |\n",
        expected: "0/0",
      },
      {
        name: "shared-no-tasks",
        content: "# F\n\n## Specs\n\n- S1: something\n",
        expected: "0/0",
      },
    ];
    const created: WorkspaceRecord[] = [];
    for (const [index, entry] of cases.entries()) {
      created.push(
        await workspace({
          name: entry.name,
          lifecycle: "active",
          odd: { path: `odd/tasks/shared-${index}.md`, content: entry.content },
        }),
      );
    }

    for (const [index, createdWs] of created.entries()) {
      if (createdWs !== undefined) associate(`s-shared-${index}`, createdWs.id, createdWs.path);
    }
    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: null,
      now: () => now,
      probeGit: false,
    });

    for (const [index, entry] of cases.entries()) {
      const shared = oddTaskCounterForContent(entry.content);
      expect(shared).toBe(entry.expected);
      const row = data.workspaces.find((item) => item.workspaceId === created[index]?.id);
      expect(row?.odds[0]?.progress).toBe(shared === "unknown" ? "unknown" : `${shared} tasks`);
      expect(row?.odds[0]?.source).toBe(shared === "unknown" ? "unknown" : "current");
    }
  });

  it("tags a workspace in progress, not finished, when Commit only says this branch (S1)", async () => {
    const content = [
      "# Skills panel UX pass",
      "",
      "## Tasks",
      "",
      "| ID | Specs | Work | Route | Commit |",
      "|---|---|---|---|---|",
      "| T1 | S1 | one | inline | this branch |",
      "| T2 | S1 | two | inline | this branch |",
      "| T3 | S1 | three | inline | this branch |",
      "| T4 | S1 | four | inline | this branch |",
      "| T5 | S1 | five | inline | this branch |",
    ].join("\n");
    const identified = await workspace({
      name: "in-progress-commit",
      lifecycle: "active",
      odd: { path: "odd/tasks/skills-panel-ux-pass.md", content },
    });

    const tags = await workspaceTags(identified);
    expect(tags).toMatchObject({ active: true, finished: false, close: false });
    expect(tags.tags).toEqual(["active"]);
    expect(oddTaskCounterForContent(content)).toBe("0/5");

    associate("s-in-progress", identified.id, identified.path);
    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: identified.id,
      now: () => now,
      probeGit: false,
    });
    const row = data.workspaces.find((entry) => entry.workspaceId === identified.id);
    expect(row?.odds[0]?.progress).toBe("0/5 tasks");
    expect(row?.odds[0]?.source).toBe("current");
    expect(row?.tags).toMatchObject({ active: true, finished: false });

    const rendered = harness({
      data: managerData({ ...data, currentWorkspaceId: identified.id }),
    }).render();
    expect(rendered).toMatch(/tasks\s+0\/5/);
    expect(rendered).not.toContain("✓ finished");
  });

  it("shows unknown instead of fabricated counts when the ODD file is unreadable", async () => {
    const missing = await workspace({
      name: "lost-odd",
      lifecycle: "active",
      odd: { path: "odd/tasks/gone.md", content: null },
    });

    associate("s-lost", missing.id, missing.path);
    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: missing.id,
      now: () => now,
      probeGit: false,
    });
    const row = data.workspaces.find((entry) => entry.workspaceId === missing.id);
    expect(row?.odds[0]?.progress).toBe("unknown");
    expect(row?.odds[0]?.source).toBe("unknown");

    const rendered = harness({ data }).render();
    expect(rendered).toContain("odd/tasks/gone.md");
    expect(rendered).not.toContain("0/0");
  });

  it("Workspaces row/detail progress equals the shared /odd counter for a pending task and a zero-task doc (S3 parity)", async () => {
    const pendingContent = "# Pending\n\n## Tasks\n\n| ID | Status |\n|---|---|\n| T1 | todo |\n";
    const zeroContent = "# Zero\n\n## Specs\n\n- S1: something\n";
    const pending = await workspace({
      name: "parity-pending",
      lifecycle: "active",
      odd: { path: "odd/tasks/parity-pending.md", content: pendingContent },
    });
    const zero = await workspace({
      name: "parity-zero",
      lifecycle: "active",
      odd: { path: "odd/tasks/parity-zero.md", content: zeroContent },
    });
    associate("s-current", pending.id, pending.path);
    associate("s-current", zero.id, zero.path);
    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: pending.id,
      now: () => now,
      probeGit: false,
    });
    const pendingRow = data.workspaces.find((entry) => entry.workspaceId === pending.id);
    expect(pendingRow?.odds[0]?.progress).toBe(`${oddTaskCounterForContent(pendingContent)} tasks`);
    expect(pendingRow?.odds[0]?.progress).toBe("0/1 tasks");
    expect(pendingRow?.sessions[0]?.odd.text).toContain("0/1 tasks");
    const zeroRow = data.workspaces.find((entry) => entry.workspaceId === zero.id);
    expect(zeroRow?.odds[0]?.progress).toBe(`${oddTaskCounterForContent(zeroContent)} tasks`);
    expect(zeroRow?.odds[0]?.progress).toBe("0/0 tasks");
    expect(zeroRow?.tags).toMatchObject({ finished: true });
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
    associate("s-multi", identified.id, identified.path);
    registry.sessionOdds.record({
      sessionId: "s-multi",
      workspaceId: identified.id,
      oddPath: "odd/tasks/primary.md",
    });
    registry.sessionOdds.record({
      sessionId: "s-multi",
      workspaceId: identified.id,
      oddPath: "odd/tasks/secondary.md",
    });

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: identified.id,
      now: () => now,
      probeGit: false,
    });

    const rows = data.workspaces.filter((entry) => entry.workspaceId === identified.id);
    expect(rows.map((entry) => entry.oddPath)).toEqual([
      "odd/tasks/primary.md",
      "odd/tasks/secondary.md",
    ]);
    expect(rows.map((entry) => entry.odds.map((odd) => odd.path))).toEqual([
      ["odd/tasks/primary.md"],
      ["odd/tasks/secondary.md"],
    ]);
    expect(rows.map((entry) => entry.odds[0]?.progress)).toEqual(["2/3 tasks", "1/2 tasks"]);

    const rendered = harness({ data }).render();
    expect(rendered).toMatch(/ODD\s+odd\/tasks\/primary\.md/);
    expect(rendered).toMatch(/tasks\s+2\/3/);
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
    });

    const row = data.workspaces.find((entry) => entry.workspaceId === identified.id);
    const current = row?.sessions.find((session) => session.id === "s-current");
    const old = row?.sessions.find((session) => session.id === "s-old");

    expect(current?.isCurrent).toBe(true);
    expect(current?.odd.kind).toBe("current");
    expect(old?.isCurrent).toBe(false);
    expect(old?.odd.kind).toBe("unknown");
    expect(old?.odd.text).toContain("unknown");
  });

  it("hides managed workspaces without sessions until one is associated (S5)", async () => {
    const empty = await workspace({ name: "manual-empty", provenance: "manual" });

    let data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: null,
      now: () => now,
      probeGit: false,
    });
    expect(data.workspaces.find((entry) => entry.workspaceId === empty.id)).toBeUndefined();

    associate("s-empty", empty.id, empty.path);
    data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: null,
      now: () => now,
      probeGit: false,
    });
    const row = data.workspaces.find((entry) => entry.workspaceId === empty.id);
    expect(row?.sessionCount).toBe(1);

    const view = harness({ data: managerData(data) });
    expect(view.render()).toContain(empty.displayName);
  });

  it("never includes worker or verify child worktrees", async () => {
    const root = await workspace({ name: "root-work", lifecycle: "active" });
    associate("s-root-work", root.id, root.path);
    await workspace({ name: "worker-1", kind: "worker", parentWorkspaceId: root.id });
    await workspace({ name: "verify-1", kind: "verify", parentWorkspaceId: root.id });

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: root.id,
      now: () => now,
      probeGit: false,
    });

    // The project's own checkout is a row of its own; delegated children are never rows.
    expect(data.workspaces.map((entry) => entry.displayName)).toEqual([
      "root-work",
      "primary checkout",
    ]);
  });

  it("lists the conversations recorded in the project's primary checkout", async () => {
    const root = await workspace({ name: "root-work", lifecycle: "active" });
    associate("s-root-work-2", root.id, root.path);
    // A conversation from before this extension existed: recorded, associated with nothing.
    registry.sessions.upsert({
      id: "s-old",
      repositoryId,
      name: "before the plugin",
      file: null,
      meaningful: true,
    });

    const data = await loadManagerData({
      registry,
      repositoryId,
      sessionId: "s-current",
      currentWorkspaceId: root.id,
      now: () => now,
      probeGit: false,
    });

    const primary = data.workspaces.find((entry) => entry.isPrimaryCheckout === true);
    expect(primary?.displayName).toBe("primary checkout");
    expect(primary?.status).toBe("active");
    expect(primary?.sessions.map((session) => session.name)).toEqual(["before the plugin"]);
    // The conversation belongs to the checkout, not to the managed worktree next to it.
    const managed = data.workspaces.find((entry) => entry.workspaceId === root.id);
    expect(managed?.sessions.map((session) => session.name)).not.toContain("before the plugin");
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
    });

    expect(data.integrations.map((row) => row.id)).toEqual([pending.id]);
    expect(data.integrations[0]?.status).toBe("pending");
    expect(data.integrations[0]?.childPath).toBe(child.path);
  });
});
