import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWorktree,
  listWorktrees,
  type RunGitOptions,
  runGit,
} from "../../../src/core/git/index.ts";
import { newId, shortId } from "../../../src/core/ids.ts";
import {
  ChildWorkspaceLimitError,
  createChildWorkspace,
  createRootWorkspace,
  DestinationExistsError,
} from "../../../src/core/lifecycle/index.ts";
import { commitAll, git } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle, testConfig } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

describe("createRootWorkspace", () => {
  it("persists the creation intent before any mutating Git operation", async () => {
    const observed: Array<{ state: string | null; path: string | null }> = [];
    const record = await createRootWorkspace({
      ...h.context(),
      git: {
        createWorktree: async (options) => {
          const intents = h.registry.workspaces.list({ creationState: "intent" });
          observed.push({
            state: intents[0]?.creationState ?? null,
            path: intents[0]?.path ?? null,
          });
          await createWorktree(options);
        },
      },
    });

    expect(observed).toEqual([{ state: "intent", path: record.path }]);
    expect(record.creationState).toBe("created");
    expect(existsSync(record.path)).toBe(true);
  });

  it("marks a failed creation as a recoverable record when Git refuses", async () => {
    const promise = createRootWorkspace({
      ...h.context(),
      git: {
        createWorktree: async () => {
          throw new Error("simulated git failure");
        },
      },
    });

    await expect(promise).rejects.toThrow("simulated git failure");
    const failed = h.registry.workspaces.list({ creationState: "failed" });
    expect(failed).toHaveLength(1);
    const record = failed[0];
    expect(record?.path).toBe(join(h.root, ".pi-worktrees", `repo-${shortId(record?.id ?? "")}`));
    expect(h.registry.journal.list({ operation: "workspace_create" }).at(-1)?.state).toBe("failed");
  });

  it("refuses to overwrite an existing destination", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const path = join(h.root, ".pi-worktrees", `repo-${shortId(id)}`);
    await mkdir(path, { recursive: true });

    const promise = createRootWorkspace({ ...h.context(), id });

    await expect(promise).rejects.toBeInstanceOf(DestinationExistsError);
    expect(h.registry.workspaces.list()).toHaveLength(0);
    expect(existsSync(path)).toBe(true);
  });

  it("resolves the configured base without fetching, rebasing or merging", async () => {
    const base = await commitAll(h.repo, "second commit");
    const calls: string[] = [];
    const config = testConfig({ naming: { baseRef: base } });

    const record = await createRootWorkspace({
      ...h.context({ config }),
      git: {
        runGit: async (cwd: string, args: readonly string[], options?: RunGitOptions) => {
          calls.push(args.join(" "));
          return runGit(cwd, args, options);
        },
      },
    });

    expect(record.baseRevision).toBe(base);
    expect((await git(record.path, ["rev-parse", "HEAD"])).trim()).toBe(base);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((call) => /\b(fetch|pull|rebase|merge)\b/.test(call))).toBe(false);
  });

  it("uses the explicit base instead of the current HEAD", async () => {
    const first = (await git(h.repo, ["rev-parse", "HEAD"])).trim();
    await commitAll(h.repo, "later commit");

    const record = await createRootWorkspace(h.context({ base: first }));

    expect(record.baseRevision).toBe(first);
    expect((await git(record.path, ["rev-parse", "HEAD"])).trim()).toBe(first);
  });

  it("creates manual workspaces durably without any session", async () => {
    const named = await createRootWorkspace(h.context({ name: "Feature Work" }));

    expect(named.provenance).toBe("manual");
    expect(named.namingSource).toBe("manual");
    expect(named.lifecycle).toBe("active");
    expect(named.creationState).toBe("created");
    expect(named.path).toBe(join(h.root, "repo-worktrees", `feature-work-${shortId(named.id)}`));
    expect(existsSync(named.path)).toBe(true);
    expect(h.registry.sessions.list()).toHaveLength(0);

    const unnamed = await createRootWorkspace(h.context());

    expect(unnamed.provenance).toBe("manual");
    expect(unnamed.namingSource).toBe("provisional");
    expect(unnamed.lifecycle).toBe("active");
    expect(unnamed.path).toBe(join(h.root, ".pi-worktrees", `repo-${shortId(unnamed.id)}`));
    expect(unnamed.displayName).toBe(`workspace-${shortId(unnamed.id)}`);
    expect(unnamed.gitAdminDir).not.toBeNull();
    expect(unnamed.branch).toBe(`workspace/${shortId(unnamed.id)}`);
  });

  it("is idempotent when retried with the same workspace id", async () => {
    const id = newId();

    const first = await createRootWorkspace(h.context({ id }));
    const second = await createRootWorkspace(h.context({ id }));

    expect(second).toEqual(first);
    expect(h.registry.workspaces.list()).toHaveLength(1);
    expect(await listWorktrees(h.repo)).toHaveLength(2);
  });
});

describe("createChildWorkspace", () => {
  it("creates a detached worker worktree under the child root and attaches the delegation", async () => {
    const parent = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });

    const child = await createChildWorkspace(
      h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
    );

    expect(child).not.toBeNull();
    const record = child as NonNullable<typeof child>;
    expect(record.kind).toBe("worker");
    expect(record.provenance).toBe("delegated");
    expect(record.parentWorkspaceId).toBe(parent.id);
    expect(record.path).toBe(
      join(h.root, ".pi-worktrees", ".children", `repo-${shortId(record.id)}`),
    );
    expect(record.branch).toBeNull();
    expect((await git(record.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("HEAD");
    expect(h.registry.delegations.get(delegation.id)?.childWorkspaceId).toBe(record.id);
  });

  it("creates no workspace for explore", async () => {
    const parent = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "explore",
      parentWorkspaceId: parent.id,
    });

    const child = await createChildWorkspace(
      h.context({ parentWorkspaceId: parent.id, role: "explore", delegationId: delegation.id }),
    );

    expect(child).toBeNull();
    expect(h.registry.workspaces.list({ parentWorkspaceId: parent.id })).toHaveLength(0);
  });

  it("refuses while the configured child concurrency bound is reached", async () => {
    const config = testConfig({ retention: { maxConcurrentChildren: 1 } });
    const parent = await createRootWorkspace(h.context({ config }));
    const first = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const second = h.registry.delegations.create({
      role: "verify",
      parentWorkspaceId: parent.id,
    });

    await createChildWorkspace(
      h.context({ config, parentWorkspaceId: parent.id, role: "worker", delegationId: first.id }),
    );
    const promise = createChildWorkspace(
      h.context({ config, parentWorkspaceId: parent.id, role: "verify", delegationId: second.id }),
    );

    await expect(promise).rejects.toBeInstanceOf(ChildWorkspaceLimitError);
    expect(h.registry.workspaces.list({ parentWorkspaceId: parent.id })).toHaveLength(1);
  });
});
