import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRootWorkspace, removeWorkspace } from "../../../lib/lifecycle/index.ts";
import {
  allTasksDone,
  primaryTagState,
  workspaceFinished,
  workspaceTags,
} from "../../../lib/odd/index.ts";
import { commitAll, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "../lifecycle/helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

const ODD_PATH = "odd/tasks/feature.md";

function oddMarkdown(statuses: readonly string[]): string {
  const rows = statuses.map(
    (status, index) => `| T${index + 1} | S1 | work | inline | ${status} |`,
  );
  return [
    "# Feature",
    "",
    "## Specs",
    "",
    "- S1: something",
    "",
    "## Tasks",
    "",
    "| ID | Specs | Work | Route | Status |",
    "|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}

async function workspaceWithOdd(statuses: readonly string[]) {
  const workspace = await createOddWorkspace();
  await writeFileAt(workspace.path, ODD_PATH, `${oddMarkdown(statuses)}\n`);
  await commitAll(workspace.path, "odd");
  return workspace;
}

async function createOddWorkspace() {
  const created = await createRootWorkspace(h.context({ name: "odd-work" }));
  h.registry.workspaces.setOdd(created.id, {
    primaryOdd: { path: ODD_PATH, aliases: [] },
    activeOdd: ODD_PATH,
  });
  return h.registry.workspaces.get(created.id) ?? created;
}

describe("allTasksDone", () => {
  it("is true when every task is done, including a readable zero-task document (0/0)", () => {
    expect(allTasksDone({ done: 2, total: 2 })).toBe(true);
    expect(allTasksDone({ done: 1, total: 2 })).toBe(false);
    expect(allTasksDone({ done: 0, total: 0 })).toBe(true);
    expect(allTasksDone("unavailable")).toBe(false);
  });

  it("treats a readable ODD with no Tasks section as finished (0/0)", async () => {
    const workspace = await createOddWorkspace();
    await writeFileAt(
      workspace.path,
      ODD_PATH,
      "# Feature\n\n## Specs\n\n- S1: something\n\n## Log\n\n- L1: started\n",
    );
    await commitAll(workspace.path, "odd zero tasks");
    const record = h.registry.workspaces.get(workspace.id) ?? workspace;
    expect(await workspaceFinished(record)).toBe(true);
    const tags = await workspaceTags(record);
    expect(tags.finished).toBe(true);
    expect(tags.tags).toEqual(["finished"]);
  });

  it("reads the workspace's associated ODD file once for finished computation", async () => {
    const workspace = await createOddWorkspace();
    let reads = 0;
    const content = oddMarkdown(["done", "done"]);
    expect(
      await allTasksDone(workspace, {
        readFile: () => {
          reads += 1;
          return content;
        },
      }),
    ).toBe(true);
    expect(reads).toBe(1);
    expect(await workspaceFinished(workspace, { readFile: () => content })).toBe(true);
  });

  it("treats an unknown or missing ODD as not finished", async () => {
    const workspace = await createOddWorkspace();
    expect(await allTasksDone(workspace)).toBe(false);
    expect(await workspaceFinished(workspace)).toBe(false);
  });
});

describe("workspaceTags", () => {
  it("marks a workspace with neither close nor finished as active", async () => {
    const workspace = await createOddWorkspace();
    const tags = await workspaceTags(workspace);
    expect(tags).toEqual({
      active: true,
      finished: false,
      close: false,
      tags: ["active"],
    });
  });

  it("marks a workspace whose associated ODD is all done as finished, not active", async () => {
    const workspace = await workspaceWithOdd(["done", "done"]);
    const tags = await workspaceTags(h.registry.workspaces.get(workspace.id) ?? workspace);
    expect(tags.finished).toBe(true);
    expect(tags.close).toBe(false);
    expect(tags.active).toBe(false);
    expect(tags.tags).toEqual(["finished"]);
  });

  it("keeps a workspace with pending ODD tasks active", async () => {
    const workspace = await workspaceWithOdd(["done", "todo"]);
    const tags = await workspaceTags(h.registry.workspaces.get(workspace.id) ?? workspace);
    expect(tags).toMatchObject({ active: true, finished: false, close: false });
  });

  it("marks finished from commit-hash bullet tasks and withdraws it when a new task is added", async () => {
    const workspace = await createOddWorkspace();
    const markdown = (taskLines: readonly string[]) =>
      [
        "# Feature",
        "",
        "## Specs",
        "",
        "- **S1** — something",
        "",
        "## Tasks",
        "",
        ...taskLines,
      ].join("\n");
    await writeFileAt(
      workspace.path,
      ODD_PATH,
      `${markdown([
        "- T1 [x] S1 — one. Route: inline. Commit: `abc1234`",
        "- T2 [x] S1 — two. Route: inline. Commit: `def5678`",
      ])}\n`,
    );
    await commitAll(workspace.path, "odd done");
    expect((await workspaceTags(workspace)).finished).toBe(true);

    await writeFileAt(
      workspace.path,
      ODD_PATH,
      `${markdown([
        "- T1 [x] S1 — one. Route: inline. Commit: `abc1234`",
        "- T2 [x] S1 — two. Route: inline. Commit: `def5678`",
        "- T3 [ ] S1 — added later",
      ])}\n`,
    );
    await commitAll(workspace.path, "odd new task");
    const tags = await workspaceTags(workspace);
    expect(tags.finished).toBe(false);
    expect(tags.active).toBe(true);
    expect(tags.tags).toEqual(["active"]);
  });

  it("derives close from the persisted closed state and from a missing path", async () => {
    const workspace = await workspaceWithOdd(["done", "done"]);
    await removeWorkspace(h.context({ workspaceId: workspace.id, acknowledgeUniqueCommits: true }));

    const closed = h.registry.workspaces.get(workspace.id);
    expect(closed?.closed).toBe(true);
    const tags = await workspaceTags(closed ?? workspace, { repositoryPath: h.repo });
    expect(tags.close).toBe(true);
    expect(tags.finished).toBe(true);
    expect(tags.active).toBe(false);
    expect(tags.tags).toEqual(["close", "finished"]);
    // The kept branch still supplies the associated ODD when no explicit repo path is given.
    expect((await workspaceTags(closed ?? workspace)).finished).toBe(true);
  });

  it("marks a workspace whose directory disappeared as close even before reconciliation", async () => {
    const workspace = await createOddWorkspace();
    const tags = await workspaceTags(
      { ...(h.registry.workspaces.get(workspace.id) ?? workspace), path: `${h.root}/gone` },
      { pathExists: () => false },
    );
    expect(tags.close).toBe(true);
    expect(tags.active).toBe(false);
  });

  it("always marks the primary checkout active", () => {
    expect(primaryTagState()).toEqual({
      active: true,
      finished: false,
      close: false,
      tags: ["active"],
    });
  });
});
