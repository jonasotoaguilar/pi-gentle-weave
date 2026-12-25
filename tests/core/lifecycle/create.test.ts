import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWorktree,
  listWorktrees,
  type RunGitOptions,
  runGit,
} from "../../../lib/git/index.ts";
import { newId, shortId } from "../../../lib/ids.ts";
import {
  ChildWorkspaceLimitError,
  createChildWorkspace,
  createRootWorkspace,
  DestinationExistsError,
} from "../../../lib/lifecycle/index.ts";
import {
  PLATFORM_MARKER_FILE,
  ProvisionError,
  platformSignature,
} from "../../../lib/provision/index.ts";
import { commitAll, git, writeFileAt } from "../git/helpers.ts";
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
    expect(record?.path).toBe(
      join(h.root, ".pi-worktrees", "repo", `workspace-${shortId(record?.id ?? "")}`),
    );
    expect(h.registry.journal.list({ operation: "workspace_create" }).at(-1)?.state).toBe("failed");
  });

  it("prunes the registration and deletes the branch when the created worktree directory vanishes", async () => {
    const promise = createRootWorkspace({
      ...h.context(),
      git: {
        adminDir: async (path: string) => {
          await rm(path, { recursive: true, force: true });
          throw new Error("simulated admin dir failure");
        },
      },
    });

    await expect(promise).rejects.toThrow("simulated admin dir failure");
    const failed = h.registry.workspaces.list({ creationState: "failed" });
    expect(failed).toHaveLength(1);
    const record = failed[0] as NonNullable<(typeof failed)[number]>;
    expect(record.branch).not.toBeNull();
    const listed = await listWorktrees(h.repo);
    expect(listed.map((entry) => entry.path)).not.toContain(record.path);
    const branchCheck = await runGit(h.repo, ["branch", "--list", record.branch ?? ""], {
      allowFailure: true,
    });
    expect(branchCheck.stdout.trim()).toBe("");
  });

  it("removes the worktree and branch when createWorktree creates then throws", async () => {
    const promise = createRootWorkspace({
      ...h.context(),
      git: {
        createWorktree: async (options) => {
          await createWorktree(options);
          throw new Error("simulated post-create failure");
        },
      },
    });

    await expect(promise).rejects.toThrow("simulated post-create failure");
    const failed = h.registry.workspaces.list({ creationState: "failed" });
    expect(failed).toHaveLength(1);
    const record = failed[0] as NonNullable<(typeof failed)[number]>;
    expect(existsSync(record.path)).toBe(false);
    const listed = await listWorktrees(h.repo);
    expect(listed.map((entry) => entry.path)).not.toContain(record.path);
    const branchCheck = await runGit(h.repo, ["branch", "--list", record.branch ?? ""], {
      allowFailure: true,
    });
    expect(branchCheck.stdout.trim()).toBe("");
  });

  it("cleans up a vanished worktree with a relative Git admin pointer", async () => {
    await git(h.repo, ["config", "worktree.useRelativePaths", "true"]);
    const failure = new Error("worktree vanished before provisioning");
    await expect(
      createRootWorkspace({
        ...h.context(),
        git: {
          async adminDir(path) {
            await rm(path, { recursive: true });
            throw failure;
          },
        },
      }),
    ).rejects.toBe(failure);

    const [record] = h.registry.workspaces.list({ creationState: "failed" });
    expect(record).toBeDefined();
    expect((await listWorktrees(h.repo)).some(({ path }) => path === record?.path)).toBe(false);
    expect((await git(h.repo, ["branch", "--list", record?.branch ?? ""])).trim()).toBe("");
  });

  it("preserves a competing writer's worktree at the requested destination", async () => {
    let competingPath = "";
    await expect(
      createRootWorkspace({
        ...h.context(),
        git: {
          async createWorktree(options) {
            competingPath = options.path;
            await git(h.repo, ["worktree", "add", "-b", "other-writer", competingPath]);
            await writeFile(join(competingPath, "untracked.txt"), "other writer's work");
            await createWorktree(options);
          },
        },
      }),
    ).rejects.toBeInstanceOf(DestinationExistsError);

    expect((await listWorktrees(h.repo)).some((row) => row.path === competingPath)).toBe(true);
    expect(await readFile(join(competingPath, "untracked.txt"), "utf8")).toBe(
      "other writer's work",
    );
  });

  it("preserves unrelated missing worktree registrations during failed-create cleanup", async () => {
    const unrelatedPath = join(h.root, "unrelated-wt");
    await createWorktree({
      repoPath: h.repo,
      path: unrelatedPath,
      branch: "unrelated-branch",
      startPoint: "HEAD",
    });
    await rm(unrelatedPath, { recursive: true, force: true });
    await git(h.repo, ["config", "gc.worktreePruneExpire", "now"]);

    const promise = createRootWorkspace({
      ...h.context(),
      git: {
        adminDir: async (path: string) => {
          await rm(path, { recursive: true, force: true });
          throw new Error("simulated admin dir failure");
        },
      },
    });

    await expect(promise).rejects.toThrow("simulated admin dir failure");
    const listed = await listWorktrees(h.repo);
    expect(listed.map((entry) => entry.path)).toContain(unrelatedPath);
  });

  it("never deletes a pre-existing branch when worktree creation fails", async () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const branch = `workspace-${shortId(id)}`;
    await git(h.repo, ["branch", branch]);

    const promise = createRootWorkspace({ ...h.context(), id });

    await expect(promise).rejects.toThrow();
    const branchCheck = await runGit(h.repo, ["branch", "--list", branch], {
      allowFailure: true,
    });
    expect(branchCheck.stdout.trim()).toContain(branch);
  });

  it("refuses to overwrite an existing destination", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const path = join(h.root, ".pi-worktrees", "repo", `workspace-${shortId(id)}`);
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
    expect(named.path).toBe(
      join(h.root, ".pi-worktrees", "repo", `feature-work-${shortId(named.id)}`),
    );
    expect(existsSync(named.path)).toBe(true);
    expect(h.registry.sessions.list()).toHaveLength(0);

    // Nothing is named provisionally any more: an unnamed root is refused outright.
    await expect(createRootWorkspace(h.context({ name: null }))).rejects.toThrow(
      /requires a manual name/,
    );
    expect(h.registry.workspaces.list()).toHaveLength(1);
  });

  it("is idempotent when retried with the same workspace id", async () => {
    const id = newId();

    const first = await createRootWorkspace(h.context({ id }));
    const second = await createRootWorkspace(h.context({ id }));

    expect(second).toEqual(first);
    expect(h.registry.workspaces.list()).toHaveLength(1);
    expect(await listWorktrees(h.repo)).toHaveLength(2);
  });

  it("provisions the expanded allowlist and multi-language dependency symlinks from the primary checkout by default", async () => {
    await writeFileAt(
      h.repo,
      ".gitignore",
      ".env\n.env.*\n.envrc\n.npmrc\nconfig/master.key\nnode_modules\n.venv\ntarget\n",
    );
    await writeFileAt(
      h.repo,
      "package.json",
      JSON.stringify({ name: "fixture", dependencies: { "left-pad": "1.0.0" } }),
    );
    await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(h.repo, "ignore rules and manifests");
    await writeFileAt(h.repo, ".env", "ROOT=1\n");
    await writeFileAt(h.repo, ".env.local", "LOCAL=1\n");
    await writeFileAt(h.repo, ".envrc", "UNLISTED=1\n");
    await writeFileAt(h.repo, ".npmrc", "registry=example\n");
    await chmod(join(h.repo, ".npmrc"), 0o600);
    await writeFileAt(h.repo, "config/master.key", "MASTER=1\n");
    await chmod(join(h.repo, "config/master.key"), 0o600);
    await writeFileAt(h.repo, "node_modules/left-pad/index.js", "module.exports=1;\n");
    await writeFileAt(h.repo, "node_modules/@scope/pkg/index.js", "module.exports=2;\n");
    await writeFileAt(h.repo, "packages/app/node_modules/nested/index.js", "module.exports=3;\n");
    await writeFileAt(h.repo, ".venv/bin/python", "python\n");
    await writeFileAt(h.repo, "target/debug/app", "bin\n");

    const record = await createRootWorkspace(h.context());

    expect(await readFile(join(record.path, ".env"), "utf8")).toBe("ROOT=1\n");
    expect(await readFile(join(record.path, ".env.local"), "utf8")).toBe("LOCAL=1\n");
    expect(existsSync(join(record.path, ".envrc"))).toBe(false);
    expect(await readFile(join(record.path, ".npmrc"), "utf8")).toBe("registry=example\n");
    expect((await lstat(join(record.path, ".npmrc"))).isSymbolicLink()).toBe(false);
    expect((await stat(join(record.path, ".npmrc"))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(record.path, "config/master.key"), "utf8")).toBe("MASTER=1\n");
    expect((await lstat(join(record.path, "config/master.key"))).isSymbolicLink()).toBe(false);

    const nestedModules = join(record.path, "packages/app/node_modules");
    expect((await lstat(nestedModules)).isSymbolicLink()).toBe(false);
    expect((await lstat(nestedModules)).isDirectory()).toBe(true);
    expect((await lstat(join(nestedModules, "nested"))).isSymbolicLink()).toBe(true);
    expect(await realpath(join(nestedModules, "nested"))).toBe(
      await realpath(join(h.repo, "packages/app/node_modules/nested")),
    );
    expect((await lstat(join(record.path, ".venv/bin"))).isSymbolicLink()).toBe(true);
    expect(await realpath(join(record.path, ".venv/bin"))).toBe(
      await realpath(join(h.repo, ".venv/bin")),
    );
    expect((await lstat(join(record.path, "target/debug"))).isSymbolicLink()).toBe(true);

    const modules = join(record.path, "node_modules");
    expect((await lstat(modules)).isSymbolicLink()).toBe(false);
    expect((await lstat(modules)).isDirectory()).toBe(true);
    const entry = join(modules, "left-pad");
    expect((await lstat(entry)).isSymbolicLink()).toBe(true);
    expect(await realpath(entry)).toBe(await realpath(join(h.repo, "node_modules/left-pad")));
    const scoped = join(modules, "@scope");
    expect((await lstat(scoped)).isSymbolicLink()).toBe(false);
    expect((await lstat(join(scoped, "pkg"))).isSymbolicLink()).toBe(true);
    expect(await realpath(join(scoped, "pkg"))).toBe(
      await realpath(join(h.repo, "node_modules/@scope/pkg")),
    );

    const marker = JSON.parse(await readFile(join(modules, PLATFORM_MARKER_FILE), "utf8")) as {
      signature?: string;
      source?: string;
    };
    expect(marker).toEqual({ signature: platformSignature(), source: await realpath(h.repo) });
    expect(existsSync(join(h.repo, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);

    // The verifier preparer discovers dependency directories from Git's ignored listing.
    const ignored = await git(record.path, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "--no-empty-directory",
    ]);
    expect(ignored.split("\n")).toContain("node_modules/");
  });

  it("falls back when root dependency reuse validation fails, leaving the primary untouched", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules\n");
    await commitAll(h.repo, "ignore rules");
    const mismatched = JSON.stringify({ signature: "other-platform-other-arch-0" });
    await writeFileAt(h.repo, `node_modules/${PLATFORM_MARKER_FILE}`, mismatched);
    await writeFileAt(h.repo, "node_modules/dummy-dep/index.js", "module.exports = 1;\n");

    const record = await createRootWorkspace(h.context());

    const copied = join(record.path, "node_modules/dummy-dep/index.js");
    expect(await readFile(copied, "utf8")).toBe("module.exports = 1;\n");
    expect((await lstat(join(record.path, "node_modules/dummy-dep"))).isSymbolicLink()).toBe(false);
    const marker = JSON.parse(
      await readFile(join(record.path, "node_modules", PLATFORM_MARKER_FILE), "utf8"),
    ) as { signature?: string };
    expect(marker.signature).toBe(platformSignature());
    expect(await readFile(join(h.repo, `node_modules/${PLATFORM_MARKER_FILE}`), "utf8")).toBe(
      mismatched,
    );
  });

  it("succeeds without dependencies when the primary has no node_modules", async () => {
    const record = await createRootWorkspace(h.context());

    expect(record.creationState).toBe("created");
    expect(existsSync(join(record.path, "node_modules"))).toBe(false);
  });

  it("marks root creation failed when provisioning fails", async () => {
    await writeFileAt(h.repo, ".gitignore", ".env\n");
    await commitAll(h.repo, "ignore rules");
    await writeFileAt(h.repo, ".env", "DUMMY=1\n");
    const config = testConfig({ provisioning: { allowlist: [".env", "../escape"] } });

    const error = await createRootWorkspace(h.context({ config })).catch(
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(ProvisionError);
    expect((error as ProvisionError).code).toBe("invalid-allowlist-entry");
    expect((error as Error).message).toContain("../escape");
    const failed = h.registry.workspaces.list({ creationState: "failed" });
    expect(failed).toHaveLength(1);
    expect(h.registry.workspaces.list({ creationState: "created" })).toHaveLength(0);
    const journal = h.registry.journal.list({ operation: "workspace_create" }).at(-1);
    expect(journal?.state).toBe("failed");
    expect(String((journal?.payload as { error?: unknown } | null)?.error)).toContain("../escape");
    const record = failed[0] as NonNullable<(typeof failed)[number]>;
    expect(existsSync(record.path)).toBe(false);
    const branchCheck = await runGit(h.repo, ["branch", "--list", record.branch ?? ""], {
      allowFailure: true,
    });
    expect(branchCheck.stdout.trim()).toBe("");
  });
});

describe("createChildWorkspace", () => {
  it("preserves a competing detached worktree at the child destination", async () => {
    const parent = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    let competingPath = "";
    await expect(
      createChildWorkspace({
        ...h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
        git: {
          async createWorktree(options) {
            competingPath = options.path;
            await git(h.repo, ["worktree", "add", "--detach", competingPath]);
            await writeFile(join(competingPath, "note.txt"), "other writer's work");
            await createWorktree(options);
          },
        },
      }),
    ).rejects.toThrow(/destination already exists/i);
    expect((await listWorktrees(h.repo)).some(({ path }) => path === competingPath)).toBe(true);
    expect(await readFile(join(competingPath, "note.txt"), "utf8")).toBe("other writer's work");
  });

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
    expect(record.path).toBe(join(h.root, ".pi-worktrees", "repo", ".workers", shortId(record.id)));
    expect(record.branch).toBeNull();
    expect(record.displayName).toBe("workspace--worker");
    expect(record.namingSource).toBe("manual");
    expect(record.lifecycle).toBe("provisional");
    expect((await git(record.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe("HEAD");
    expect(h.registry.delegations.get(delegation.id)?.childWorkspaceId).toBe(record.id);
  });

  it("keeps an existing recorded child path from the legacy .children layout", async () => {
    const parent = await createRootWorkspace(h.context());
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const id = newId();
    const legacyPath = join(h.root, ".pi-worktrees", "repo", ".children", shortId(id));
    h.registry.workspaces.createIntent({
      id,
      repositoryId: parent.repositoryId,
      kind: "worker",
      provenance: "delegated",
      displayName: `${parent.displayName}--worker`,
      namingSource: "manual",
      path: legacyPath,
      branch: null,
      baseRevision: null,
      parentWorkspaceId: parent.id,
      lifecycle: "provisional",
    });

    const child = await createChildWorkspace(
      h.context({
        id,
        parentWorkspaceId: parent.id,
        role: "worker",
        delegationId: delegation.id,
      }),
    );

    expect(child?.path).toBe(legacyPath);
    expect(existsSync(legacyPath)).toBe(true);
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
