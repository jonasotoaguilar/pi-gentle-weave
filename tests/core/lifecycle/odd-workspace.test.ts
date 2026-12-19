import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listWorktrees } from "../../../lib/git/index.ts";
import { newId, shortId } from "../../../lib/ids.ts";
import {
  createOrReuseOddWorkspace,
  DestinationExistsError,
  LifecycleError,
} from "../../../lib/lifecycle/index.ts";
import { OddPathError } from "../../../lib/odd/index.ts";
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

const oddPath = "odd/tasks/my-feature.md";

describe("createOrReuseOddWorkspace", () => {
  it("creates a root workspace named after the ODD title, on the default branch, active and owning the ODD", async () => {
    const mainHead = (await git(h.repo, ["rev-parse", "HEAD"])).trim();
    // The primary checkout moves to a feature branch with its own commit and a dirty file:
    // the ODD workspace must still be born from the default branch (main), clean.
    await git(h.repo, ["checkout", "-q", "-b", "feature-current"]);
    await commitAll(h.repo, "feature commit");
    await writeFile(join(h.repo, "dirty.txt"), "uncommitted\n");

    const result = await createOrReuseOddWorkspace(
      h.context({ oddPath, oddTitle: "My Cool Feature!" }),
    );

    expect(result.created).toBe(true);
    expect(result.needsRestore).toBe(false);
    const ws = result.workspace;
    expect(ws.displayName).toBe("my-cool-feature");
    expect(ws.namingSource).toBe("odd");
    expect(ws.provenance).toBe("manual");
    expect(ws.lifecycle).toBe("active");
    expect(ws.creationState).toBe("created");
    expect(ws.branch).toBe("feat/my-cool-feature");
    expect(ws.path).toBe(
      join(h.root, ".pi-worktrees", "repo", `my-cool-feature-${shortId(ws.id)}`),
    );
    expect(existsSync(ws.path)).toBe(true);
    expect(ws.primaryOdd).toEqual({ path: oddPath, aliases: [] });
    expect(ws.activeOdd).toBe(oddPath);
    expect(ws.baseRevision).toBe(mainHead);
    expect((await git(ws.path, ["rev-parse", "HEAD"])).trim()).toBe(mainHead);
    expect((await git(ws.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      "feat/my-cool-feature",
    );
    expect(existsSync(join(ws.path, "dirty.txt"))).toBe(false);
    expect(h.registry.workspaces.get(ws.id)).toEqual(ws);
  });

  it("derives the slug from the file stem when there is no title", async () => {
    const result = await createOrReuseOddWorkspace(
      h.context({ oddPath: "odd/tasks/plain-thing.md" }),
    );

    expect(result.created).toBe(true);
    expect(result.workspace.displayName).toBe("plain-thing");
    expect(result.workspace.branch).toBe("feat/plain-thing");
    expect(result.workspace.path).toBe(
      join(h.root, ".pi-worktrees", "repo", `plain-thing-${shortId(result.workspace.id)}`),
    );
  });

  it("infers a conventional branch type from the ODD content heading while keeping the ODD slug as name", async () => {
    const result = await createOrReuseOddWorkspace(
      h.context({
        oddPath: "odd/tasks/my-feature.md",
        oddContent: "# Fix broken login flow\n\nDetails mention other things.\n",
      }),
    );

    expect(result.workspace.displayName).toBe("my-feature");
    expect(result.workspace.branch).toBe("fix/my-feature");
    expect((await git(result.workspace.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim()).toBe(
      "fix/my-feature",
    );
  });

  it("honours the configured baseRef as the base revision", async () => {
    const first = (await git(h.repo, ["rev-parse", "HEAD"])).trim();
    await commitAll(h.repo, "later on main");
    const config = testConfig({ naming: { baseRef: first } });

    const result = await createOrReuseOddWorkspace(h.context({ config, oddPath }));

    expect(result.workspace.baseRevision).toBe(first);
    expect((await git(result.workspace.path, ["rev-parse", "HEAD"])).trim()).toBe(first);
  });

  it("returns the existing owner with created:false and never duplicates it", async () => {
    const first = await createOrReuseOddWorkspace(h.context({ oddPath }));
    const second = await createOrReuseOddWorkspace(h.context({ oddPath }));

    expect(second.created).toBe(false);
    expect(second.needsRestore).toBe(false);
    expect(second.workspace.id).toBe(first.workspace.id);
    expect(h.registry.workspaces.list()).toHaveLength(1);
    expect(await listWorktrees(h.repo)).toHaveLength(2);
  });

  it("reports needsRestore when the owner is archived or missing, without creating a duplicate", async () => {
    const first = await createOrReuseOddWorkspace(h.context({ oddPath }));

    h.registry.workspaces.setLifecycle(first.workspace.id, "archived");
    const archived = await createOrReuseOddWorkspace(h.context({ oddPath }));
    expect(archived.created).toBe(false);
    expect(archived.needsRestore).toBe(true);
    expect(archived.workspace.id).toBe(first.workspace.id);

    h.registry.workspaces.setLifecycle(first.workspace.id, "missing");
    const missing = await createOrReuseOddWorkspace(h.context({ oddPath }));
    expect(missing.created).toBe(false);
    expect(missing.needsRestore).toBe(true);
    expect(missing.workspace.id).toBe(first.workspace.id);

    expect(h.registry.workspaces.list()).toHaveLength(1);
    expect(await listWorktrees(h.repo)).toHaveLength(2);
  });

  it("creates exactly one workspace for two simultaneous calls for the same ODD", async () => {
    const [a, b] = await Promise.all([
      createOrReuseOddWorkspace(h.context({ oddPath })),
      createOrReuseOddWorkspace(h.context({ oddPath })),
    ]);

    expect(a.workspace.id).toBe(b.workspace.id);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    expect(a.needsRestore).toBe(false);
    expect(b.needsRestore).toBe(false);
    expect(h.registry.workspaces.list()).toHaveLength(1);
    expect(await listWorktrees(h.repo)).toHaveLength(2);
  });

  it("fails closed with a LifecycleError and leaves no row when the slug branch already exists", async () => {
    await git(h.repo, ["branch", "feat/my-feature"]);

    const promise = createOrReuseOddWorkspace(h.context({ oddPath }));

    await expect(promise).rejects.toBeInstanceOf(LifecycleError);
    await expect(createOrReuseOddWorkspace(h.context({ oddPath }))).rejects.toThrow(
      /branch already exists: feat\/my-feature/,
    );
    expect(h.registry.workspaces.list()).toHaveLength(0);
    expect(await listWorktrees(h.repo)).toHaveLength(1);
  });

  it("fails closed and leaves no row when the workspace path already exists", async () => {
    const id = newId();
    const path = join(h.root, ".pi-worktrees", "repo", `my-feature-${shortId(id)}`);
    await mkdir(path, { recursive: true });

    const promise = createOrReuseOddWorkspace(h.context({ id, oddPath }));

    await expect(promise).rejects.toBeInstanceOf(DestinationExistsError);
    expect(h.registry.workspaces.list()).toHaveLength(0);
    expect(existsSync(path)).toBe(true);
    expect(await listWorktrees(h.repo)).toHaveLength(1);
  });

  it("provisions the expanded allowlist and multi-language dependency symlinks from the primary checkout by default", async () => {
    await writeFileAt(
      h.repo,
      ".gitignore",
      ".env\n.env.*\n.envrc\n.npmrc\nconfig/master.key\nnode_modules\nvendor\n",
    );
    await writeFileAt(
      h.repo,
      "package.json",
      JSON.stringify({ name: "fixture", dependencies: { "left-pad": "1.0.0" } }),
    );
    await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(h.repo, "ignore rules and manifests");
    await writeFileAt(h.repo, ".env", "ODD=1\n");
    await writeFileAt(h.repo, ".env.test", "TEST=1\n");
    await writeFileAt(h.repo, ".envrc", "UNLISTED=1\n");
    await writeFileAt(h.repo, ".npmrc", "registry=odd\n");
    await chmod(join(h.repo, ".npmrc"), 0o600);
    await writeFileAt(h.repo, "config/master.key", "MASTER=odd\n");
    await chmod(join(h.repo, "config/master.key"), 0o600);
    await writeFileAt(h.repo, "node_modules/left-pad/index.js", "module.exports=1;\n");
    await writeFileAt(h.repo, "node_modules/@scope/pkg/index.js", "module.exports=2;\n");
    await writeFileAt(h.repo, "vendor/lib/code.go", "package lib\n");

    const result = await createOrReuseOddWorkspace(
      h.context({ oddPath, oddTitle: "Provisioned Feature" }),
    );

    expect(result.created).toBe(true);
    const ws = result.workspace;
    expect(await readFile(join(ws.path, ".env"), "utf8")).toBe("ODD=1\n");
    expect(await readFile(join(ws.path, ".env.test"), "utf8")).toBe("TEST=1\n");
    expect(existsSync(join(ws.path, ".envrc"))).toBe(false);
    expect(await readFile(join(ws.path, ".npmrc"), "utf8")).toBe("registry=odd\n");
    expect((await lstat(join(ws.path, ".npmrc"))).isSymbolicLink()).toBe(false);
    expect((await stat(join(ws.path, ".npmrc"))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(ws.path, "config/master.key"), "utf8")).toBe("MASTER=odd\n");
    expect((await lstat(join(ws.path, "config/master.key"))).isSymbolicLink()).toBe(false);
    expect((await lstat(join(ws.path, "vendor/lib"))).isSymbolicLink()).toBe(true);
    expect(await realpath(join(ws.path, "vendor/lib"))).toBe(
      await realpath(join(h.repo, "vendor/lib")),
    );

    const modules = join(ws.path, "node_modules");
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

    const ignored = await git(ws.path, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "--no-empty-directory",
    ]);
    expect(ignored.split("\n")).toContain("node_modules/");
  });

  it("marks ODD creation failed when provisioning fails", async () => {
    await writeFileAt(h.repo, ".gitignore", ".env\n");
    await commitAll(h.repo, "ignore rules");
    await writeFileAt(h.repo, ".env", "DUMMY=1\n");
    const config = testConfig({ provisioning: { allowlist: [".env", "../escape"] } });

    const error = await createOrReuseOddWorkspace(h.context({ config, oddPath })).catch(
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
  });

  it("rejects a non-canonical ODD path before any git call", async () => {
    const gitCalls: string[] = [];
    const spy = (name: string) => async () => {
      gitCalls.push(name);
      throw new Error(`git must not be called: ${name}`);
    };
    const context = h.context({
      oddPath: "../odd/tasks/my-feature.md",
      git: {
        resolveRepository: spy("resolveRepository") as never,
        runGit: spy("runGit") as never,
        createWorktree: spy("createWorktree") as never,
      },
    });

    await expect(createOrReuseOddWorkspace(context)).rejects.toBeInstanceOf(OddPathError);
    await expect(
      createOrReuseOddWorkspace(h.context({ oddPath: "/abs/odd/tasks/my-feature.md" })),
    ).rejects.toBeInstanceOf(OddPathError);
    expect(gitCalls).toEqual([]);
    expect(h.registry.workspaces.list()).toHaveLength(0);
    expect(h.registry.repositories.list()).toHaveLength(0);
  });
});
