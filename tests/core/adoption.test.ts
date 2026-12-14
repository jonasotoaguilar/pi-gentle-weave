import { realpathSync } from "node:fs";
import { rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AdoptionHostPort,
  adoptionScanDue,
  scanForAdoptedWorktrees,
} from "../../lib/adoption.ts";
import type { PiNotice } from "../../lib/api.ts";
import { resolveRepository } from "../../lib/git/index.ts";
import { getLease } from "../../lib/registry/index.ts";
import type { RuntimeState } from "../../lib/runtime.ts";
import { createStubAdapter, runtimeState } from "../pi/fake.ts";
import { git } from "./git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "./lifecycle/helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

async function repository() {
  const info = await resolveRepository(h.repo);
  const record = h.registry.repositories.upsert({
    commonDir: info.commonDir,
    primaryPath: info.primaryPath,
  });
  return {
    id: record.id,
    commonDir: record.commonDir,
    topLevel: info.topLevel,
    primaryPath: record.primaryPath,
  };
}

async function primaryState(): Promise<RuntimeState> {
  return runtimeState({
    adapter: createStubAdapter(),
    binding: { kind: "primary", primaryPath: h.repo },
    registry: h.registry,
    repository: await repository(),
    config: h.config,
    stateDir: h.stateDir,
    sessionId: "session-1",
  });
}

/** Host port capturing every adoption effect the scan is allowed to produce. */
function adoptionHost() {
  const notices: PiNotice[] = [];
  const entries: Array<{ type: string; data: unknown }> = [];
  const emitted: Array<{ name: string; data: unknown }> = [];
  const host: AdoptionHostPort = {
    appendEntry: (type, data) => entries.push({ type, data }),
    emit: (name, data) => emitted.push({ name, data }),
    notify: (notice) => notices.push(notice),
  };
  return { host, notices, entries, emitted };
}

/** Create a worktree with real Git, the way a bare `git worktree add` in bash would. */
async function addWorktree(name: string, branch: string): Promise<string> {
  const path = join(h.root, name);
  await git(h.repo, ["worktree", "add", "-b", branch, path]);
  return realpathSync(path);
}

describe("scanForAdoptedWorktrees (I6)", () => {
  it("adopts a worktree created during the session in place with provenance adopted, notifies and registers once, and takes no lease or pending move", async () => {
    const state = await primaryState();
    state.knownWorktrees = new Set([realpathSync(h.repo)]);
    const { host, notices, entries, emitted } = adoptionHost();

    const path = await addWorktree("outside-wt", "outside-branch");
    const result = await scanForAdoptedWorktrees({ state, host, cwd: h.repo });

    expect(result.adopted).toHaveLength(1);
    const workspace = result.adopted[0];
    if (!workspace) throw new Error("no adopted workspace");
    expect(workspace.path).toBe(path);
    expect(workspace.provenance).toBe("adopted");
    expect(workspace.kind).toBe("root");
    expect(workspace.lifecycle).toBe("active");
    expect(workspace.creationState).toBe("created");
    expect(workspace.branch).toBe("outside-branch");
    expect(h.registry.workspaces.list({ repositoryId: state.repository?.id ?? "" })).toHaveLength(
      1,
    );
    expect(await git(h.repo, ["worktree", "list", "--porcelain"])).toContain(path);

    expect(notices).toEqual([
      {
        kind: "info",
        message: `${path} was created outside pi-workspaces and was registered for this session (branch outside-branch); read and edit there freely.`,
      },
    ]);
    expect(entries).toEqual([
      {
        type: "gentle-pi.session-worktree/v1",
        data: { sessionId: "session-1", root: path, evidence: "pi-workspaces" },
      },
    ]);
    expect(emitted).toEqual([
      { name: "gentle-pi:session-worktree-changed", data: { sessionId: "session-1" } },
    ]);

    expect(state.binding.kind).toBe("primary");
    expect(state.pendingMove).toBeNull();
    expect(state.leases.size).toBe(0);
    expect(getLease(workspace.id, { dbPath: h.registry.dbPath })).toBeNull();
  });

  it("is idempotent: a second scan adopts, notifies and registers nothing again", async () => {
    const state = await primaryState();
    state.knownWorktrees = new Set([realpathSync(h.repo)]);
    const { host, notices, entries, emitted } = adoptionHost();
    await addWorktree("twice-wt", "twice-branch");

    const first = await scanForAdoptedWorktrees({ state, host, cwd: h.repo });
    const second = await scanForAdoptedWorktrees({ state, host, cwd: h.repo });

    expect(first.adopted).toHaveLength(1);
    expect(second.adopted).toHaveLength(0);
    expect(notices).toHaveLength(1);
    expect(entries).toHaveLength(1);
    expect(emitted).toHaveLength(1);
    expect(h.registry.workspaces.list()).toHaveLength(1);
  });

  it("registers a symlinked alias of the same worktree only once", async () => {
    const state = await primaryState();
    state.knownWorktrees = new Set([realpathSync(h.repo)]);
    const { host, notices, entries } = adoptionHost();
    const path = await addWorktree("linked-wt", "linked-branch");
    const link = join(h.root, "linked-wt-alias");
    await symlink(path, link);
    const repoLink = join(h.root, "repo-alias");
    await symlink(h.repo, repoLink);

    const viaAlias = await scanForAdoptedWorktrees({ state, host, cwd: repoLink });
    const viaReal = await scanForAdoptedWorktrees({ state, host, cwd: h.repo });

    expect(viaAlias.adopted).toHaveLength(1);
    expect(viaAlias.adopted[0]?.path).toBe(path);
    expect(viaReal.adopted).toHaveLength(0);
    expect(notices).toHaveLength(1);
    expect(entries).toHaveLength(1);
    expect(h.registry.workspaces.list()).toHaveLength(1);
  });

  it("never adopts the primary checkout", async () => {
    const state = await primaryState();
    state.knownWorktrees = new Set();
    const { host, notices, entries } = adoptionHost();

    const result = await scanForAdoptedWorktrees({ state, host, cwd: h.repo });

    expect(result.adopted).toHaveLength(0);
    expect(notices).toHaveLength(0);
    expect(entries).toHaveLength(0);
    expect(h.registry.workspaces.list()).toHaveLength(0);
  });

  it("does not adopt a worktree that already existed at the baseline", async () => {
    const state = await primaryState();
    const path = await addWorktree("preexisting-wt", "preexisting-branch");
    state.knownWorktrees = new Set([realpathSync(h.repo), path]);
    const { host, notices, entries } = adoptionHost();

    const result = await scanForAdoptedWorktrees({ state, host, cwd: h.repo });

    expect(result.adopted).toHaveLength(0);
    expect(notices).toHaveLength(0);
    expect(entries).toHaveLength(0);
    expect(h.registry.workspaces.list()).toHaveLength(0);
  });

  it("skips a prunable worktree whose directory is gone", async () => {
    const state = await primaryState();
    state.knownWorktrees = new Set([realpathSync(h.repo)]);
    const { host, notices } = adoptionHost();
    const path = await addWorktree("gone-wt", "gone-branch");
    await rm(path, { recursive: true, force: true });

    const result = await scanForAdoptedWorktrees({ state, host, cwd: h.repo });

    expect(result.adopted).toHaveLength(0);
    expect(notices).toHaveLength(0);
    expect(h.registry.workspaces.list()).toHaveLength(0);
  });

  it("warns once about a failing git scan and stays silent without a registry", async () => {
    const state = await primaryState();
    state.knownWorktrees = new Set([realpathSync(h.repo)]);
    const { host, notices } = adoptionHost();

    const failed = await scanForAdoptedWorktrees({ state, host, cwd: h.root });
    const failedAgain = await scanForAdoptedWorktrees({ state, host, cwd: h.root });
    expect(failed.adopted).toHaveLength(0);
    expect(failedAgain.adopted).toHaveLength(0);
    expect(failed.errors.length).toBeGreaterThan(0);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe("warning");

    const noRegistry = runtimeState({
      adapter: createStubAdapter(),
      binding: { kind: "primary", primaryPath: h.repo },
      registry: null,
      repository: await repository(),
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
    });
    const { host: host2, notices: notices2, entries: entries2 } = adoptionHost();
    const missing = await scanForAdoptedWorktrees({ state: noRegistry, host: host2, cwd: h.repo });
    const missingAgain = await scanForAdoptedWorktrees({
      state: noRegistry,
      host: host2,
      cwd: h.repo,
    });
    expect(missing.adopted).toHaveLength(0);
    expect(missingAgain.adopted).toHaveLength(0);
    // No registry means the session is outside any repository: nothing to adopt, nothing to say.
    expect(notices2).toHaveLength(0);
    expect(entries2).toHaveLength(0);
    expect(h.registry.workspaces.list()).toHaveLength(0);
  });

  it("scans only after bash activity, or after any tool activity in a primary session", async () => {
    const primary = await primaryState();
    expect(adoptionScanDue(primary)).toBe(false);
    primary.toolTouched = true;
    expect(adoptionScanDue(primary)).toBe(true);
    primary.bashTouched = true;
    expect(adoptionScanDue(primary)).toBe(true);

    const managed = runtimeState({
      adapter: createStubAdapter(),
      binding: {
        kind: "managed",
        workspace: {
          id: "ws-1",
          repositoryId: "repo-1",
          kind: "root",
          provenance: "manual",
          lifecycle: "active",
          creationState: "created",
          displayName: "home",
          namingSource: "manual",
          path: h.repo,
          previousPaths: [],
          branch: null,
          baseRevision: null,
          recoveryRevision: null,
          gitAdminDir: null,
          primaryOdd: null,
          associatedOdds: [],
          activeOdd: null,
          parentWorkspaceId: null,
          pendingMove: null,
          createdAt: 0,
          updatedAt: 0,
          lastActivityAt: 0,
        },
      },
      registry: h.registry,
      repository: await repository(),
      config: h.config,
      stateDir: h.stateDir,
      sessionId: "session-1",
    });
    expect(adoptionScanDue(managed)).toBe(false);
    managed.toolTouched = true;
    expect(adoptionScanDue(managed)).toBe(false);
    managed.bashTouched = true;
    expect(adoptionScanDue(managed)).toBe(true);
  });
});
