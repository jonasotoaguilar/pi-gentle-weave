import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, type WorkspaceConfig } from "../../../lib/config.ts";
import type { LifecycleContext } from "../../../lib/lifecycle/index.ts";
import { WorkspaceBlockedError } from "../../../lib/lifecycle/index.ts";
import type { Registry } from "../../../lib/registry/index.ts";
import { openRegistry } from "../../../lib/registry/index.ts";
import { commitAll, git, makeRepo, readIndexBytes } from "../git/helpers.ts";

export interface ConfigPatch {
  layout?: Partial<WorkspaceConfig["layout"]>;
  naming?: Partial<WorkspaceConfig["naming"]>;
  relocation?: Partial<WorkspaceConfig["relocation"]>;
  provisioning?: Partial<WorkspaceConfig["provisioning"]>;
  retention?: Partial<WorkspaceConfig["retention"]>;
  rolePolicies?: Partial<WorkspaceConfig["rolePolicies"]>;
  enabled?: boolean;
  strict?: boolean;
  adapter?: WorkspaceConfig["adapter"];
  debug?: boolean;
}

/** Build a full configuration from the defaults plus a shallow-per-section patch. */
export function testConfig(patch: ConfigPatch = {}): WorkspaceConfig {
  return {
    ...defaultConfig,
    ...patch,
    layout: { ...defaultConfig.layout, ...patch.layout },
    naming: { ...defaultConfig.naming, ...patch.naming },
    relocation: { ...defaultConfig.relocation, ...patch.relocation },
    provisioning: { ...defaultConfig.provisioning, ...patch.provisioning },
    retention: { ...defaultConfig.retention, ...patch.retention },
    rolePolicies: { ...defaultConfig.rolePolicies, ...patch.rolePolicies },
  };
}

export interface FixtureContext extends LifecycleContext {
  repoPath: string;
}

export interface LifecycleFixture {
  /** Temporary directory that owns the repository and every sibling workspace. */
  root: string;
  repo: string;
  stateDir: string;
  registry: Registry;
  config: WorkspaceConfig;
  context<T extends object>(overrides?: T): FixtureContext & T;
  cleanup(): Promise<void>;
}

/**
 * Isolated lifecycle fixture: a real Git repository in `os.tmpdir()`, a registry and a lock
 * directory outside the worktree, and cleanup of both after the test.
 */
export async function setupLifecycle(patch: ConfigPatch = {}): Promise<LifecycleFixture> {
  const fixture = await makeRepo();
  await commitAll(fixture.repo, "base");
  const stateDir = await mkdtemp(join(tmpdir(), "pi-ws-lifecycle-state-"));
  const config = testConfig(patch);
  const registry = openRegistry(join(stateDir, "registry.db"));
  let closed = false;
  return {
    root: fixture.root,
    repo: fixture.repo,
    stateDir,
    registry,
    config,
    context<T extends object>(overrides?: T): FixtureContext & T {
      return {
        repoPath: fixture.repo,
        registry,
        config,
        lockDir: stateDir,
        // Root creation requires a manual name now; tests that mean to exercise the
        // legacy unnamed rows seed a registry record directly instead.
        name: "workspace",
        ...(overrides ?? ({} as T)),
      } as FixtureContext & T;
    },
    async cleanup() {
      if (!closed) {
        closed = true;
        registry.close();
      }
      await rm(stateDir, { recursive: true, force: true });
      await rm(fixture.root, { recursive: true, force: true });
    },
  };
}

export interface WorktreeFacts {
  status: string;
  head: string;
  branch: string;
  stash: string;
  index: Buffer;
}

/**
 * Observable facts a snapshot capture must never change. `status` runs first so its stat-cache
 * refresh happens before the index is read, in both the "before" and the "after" call.
 */
export async function worktreeFacts(path: string): Promise<WorktreeFacts> {
  return {
    status: await git(path, ["status", "--porcelain"]),
    head: (await git(path, ["rev-parse", "HEAD"])).trim(),
    branch: (await git(path, ["symbolic-ref", "--short", "HEAD"])).trim(),
    stash: await git(path, ["stash", "list"]),
    index: await readIndexBytes(path),
  };
}

/** Codes of the blockers an operation refused with, failing when it was not blocked. */
export async function blockerCodes(run: Promise<unknown>): Promise<string[]> {
  try {
    await run;
  } catch (error) {
    if (error instanceof WorkspaceBlockedError) {
      return error.blockers.map((blocker) => blocker.code);
    }
    throw error;
  }
  throw new Error("expected the operation to be blocked");
}
