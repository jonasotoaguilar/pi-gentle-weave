import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computeTreeDigest,
  ensureProvisionedPathsExcluded,
  provisionWorkspace,
} from "../../../lib/provision/index.ts";

const execFileAsync = promisify(execFile);

/** Real-git provisioning safety: provisioned symlinks must never be untracked or staged. */

let root: string;
let home: string;
let globalConfig: string;
let savedEnv: NodeJS.ProcessEnv;

async function g(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: process.env,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  return stdout;
}

async function gTry(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await g(cwd, args);
  } catch {
    return null;
  }
}

async function writeAt(base: string, relativePath: string, content: string): Promise<void> {
  const target = join(base, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function infoExcludePath(cwd: string): Promise<string> {
  return (
    await g(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])
  ).trim();
}

async function readExcludeIfAny(cwd: string): Promise<string> {
  const path = await infoExcludePath(cwd);
  return (await exists(path)) ? readFile(path, "utf8") : "";
}

function countLine(text: string, line: string): number {
  return text.split("\n").filter((entry) => entry === line).length;
}

interface Fixture {
  repo: string;
  ws: string;
}

const PKG = JSON.stringify({ name: "app", dependencies: { dep: "1.0.0" } }, null, 2);
const LOCK = JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2);

/**
 * A repo whose `.gitignore` ignores only `dist/` — `node_modules` and custom `deps` are NOT
 * ignored — plus a linked worktree workspace and on-disk dependency trees with symlinks.
 */
async function makeFixture(gitignore = "dist/\n"): Promise<Fixture> {
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await g(repo, ["init", "-q", "-b", "main"]);
  await g(repo, ["config", "commit.gpgsign", "false"]);
  await writeAt(repo, ".gitignore", gitignore);
  await writeAt(repo, "README.md", "readme\n");
  await writeAt(repo, "package.json", PKG);
  await writeAt(repo, "package-lock.json", LOCK);
  await g(repo, ["add", "-A"]);
  await g(repo, ["commit", "-q", "-m", "base"]);
  // On-disk (untracked) dependency trees in the source checkout.
  await writeAt(repo, "node_modules/dep/index.js", "module.exports=1\n");
  await symlink("dep/index.js", join(repo, "node_modules/linked-tool"));
  await writeAt(repo, "deps/pkg/code.js", "code\n");
  await writeAt(repo, "deps/pkg/real.txt", "real\n");
  await symlink("real.txt", join(repo, "deps/pkg/alias.txt"));
  const ws = join(root, "ws");
  await g(repo, ["worktree", "add", "-q", ws, "-b", "feat"]);
  return { repo, ws };
}

beforeEach(async () => {
  savedEnv = { ...process.env };
  root = await mkdtemp(join(tmpdir(), "pi-ws-prov-git-"));
  home = join(root, "home");
  await mkdir(home, { recursive: true });
  globalConfig = join(root, "global-gitconfig");
  await writeFile(
    globalConfig,
    "[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n",
  );
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(root, "xdg");
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  delete process.env.GIT_DIR;
  delete process.env.GIT_WORK_TREE;
});

afterEach(async () => {
  process.env = savedEnv;
  await rm(root, { recursive: true, force: true });
});

describe("provisioned dependency symlinks are never untracked or staged (S1/S2)", () => {
  for (const strategy of ["symlink", "clone", "private"] as const) {
    it(`unignored node_modules (${strategy}): symlinks created, status/add/commit clean, one idempotent rule`, async () => {
      const { repo, ws } = await makeFixture();
      // Precondition probe: node_modules is not ignored in the source fixture.
      expect(await gTry(ws, ["check-ignore", "-q", "--", "node_modules"])).toBeNull();

      const result = await provisionWorkspace({
        sourcePath: repo,
        workspacePath: ws,
        dependencyDirs: ["node_modules"],
        nodeModules: strategy,
      });
      expect(result.manifest).toContainEqual(expect.objectContaining({ path: "node_modules" }));

      const modules = join(ws, "node_modules");
      expect((await lstat(modules)).isSymbolicLink()).toBe(false);
      expect((await lstat(join(modules, "dep"))).isSymbolicLink()).toBe(strategy === "symlink");
      // Source symlink inside the tree is preserved in the workspace.
      expect((await lstat(join(modules, "linked-tool"))).isSymbolicLink()).toBe(true);
      expect(await readFile(join(modules, "linked-tool"), "utf8")).toBe("module.exports=1\n");

      // Git must not see the provisioned dir or its symlinks at all.
      expect(await g(ws, ["status", "--porcelain"])).toBe("");
      await g(ws, ["add", "-A"]);
      expect((await g(ws, ["diff", "--cached", "--name-only"])).trim()).toBe("");
      await writeFile(join(ws, "README.md"), "changed\n");
      await g(ws, ["add", "-A"]);
      expect(await g(ws, ["diff", "--cached", "--name-only"])).toBe("README.md\n");
      await g(ws, ["commit", "-q", "-m", "only readme"]);
      const shown = await g(ws, ["show", "--name-only", "--format=", "HEAD"]);
      expect(shown).toContain("README.md");
      expect(shown).not.toContain("node_modules");
      expect(await g(ws, ["ls-files"])).not.toContain("node_modules");

      // Exactly one marked idempotent rule in the common info/exclude; no .gitignore created.
      const exclude = await readExcludeIfAny(ws);
      expect(countLine(exclude, "# pi-workspaces: provisioned symlinks")).toBe(1);
      expect(countLine(exclude, "/node_modules/")).toBe(1);
      expect(await readFile(join(ws, ".gitignore"), "utf8")).toBe("dist/\n");

      // Idempotent: provisioning again (destination already exists) adds nothing more.
      await provisionWorkspace({
        sourcePath: repo,
        workspacePath: ws,
        dependencyDirs: ["node_modules"],
        nodeModules: strategy,
      });
      const again = await readExcludeIfAny(ws);
      expect(countLine(again, "/node_modules/")).toBe(1);
      expect(countLine(again, "# pi-workspaces: provisioned symlinks")).toBe(1);
    });
  }

  it("unignored custom dependencyDirs (deps), private: preserved source symlink stays hidden and unstaged", async () => {
    const { repo, ws } = await makeFixture();
    const result = await provisionWorkspace({
      sourcePath: repo,
      workspacePath: ws,
      dependencyDirs: ["deps"],
      nodeModules: "private",
    });
    expect(result.manifest.map((entry) => entry.path)).toEqual(["deps"]);
    const alias = join(ws, "deps/pkg/alias.txt");
    expect((await lstat(alias)).isSymbolicLink()).toBe(true);
    expect(await readlink(alias)).toBe("real.txt");
    expect(await g(ws, ["status", "--porcelain"])).toBe("");
    await g(ws, ["add", "-A"]);
    expect((await g(ws, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    const exclude = await readExcludeIfAny(ws);
    expect(countLine(exclude, "/deps/")).toBe(1);
    expect(countLine(exclude, "# pi-workspaces: provisioned symlinks")).toBe(1);
  });

  it("already ignored via project .gitignore: info/exclude untouched, status/add/commit clean", async () => {
    const { ws } = await makeFixture("dist/\nnode_modules/\n");
    const before = await readExcludeIfAny(ws);
    const repo = join(root, "repo");
    const result = await provisionWorkspace({
      sourcePath: repo,
      workspacePath: ws,
      dependencyDirs: ["node_modules"],
      nodeModules: "symlink",
    });
    expect(result.manifest).toContainEqual(expect.objectContaining({ path: "node_modules" }));
    expect((await lstat(join(ws, "node_modules/dep"))).isSymbolicLink()).toBe(true);
    expect(await readExcludeIfAny(ws)).toBe(before);
    expect(await g(ws, ["status", "--porcelain"])).toBe("");
    await g(ws, ["add", "-A"]);
    expect((await g(ws, ["diff", "--cached", "--name-only"])).trim()).toBe("");
  });

  it("already ignored via global core.excludesFile: info/exclude untouched, status clean", async () => {
    const globalIgnore = join(root, "global-gitignore");
    await writeFile(globalIgnore, "node_modules/\n");
    await writeFile(
      globalConfig,
      `[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[core]\n\texcludesFile = ${globalIgnore}\n`,
    );
    const { repo, ws } = await makeFixture();
    // Trailing slash: a dir-only pattern does not match a not-yet-existing path without it.
    expect(await gTry(ws, ["check-ignore", "-q", "--", "node_modules/"])).not.toBeNull();
    const before = await readExcludeIfAny(ws);
    const result = await provisionWorkspace({
      sourcePath: repo,
      workspacePath: ws,
      dependencyDirs: ["node_modules"],
      nodeModules: "symlink",
    });
    expect(result.manifest).toContainEqual(expect.objectContaining({ path: "node_modules" }));
    expect(await readExcludeIfAny(ws)).toBe(before);
    expect(countLine(before, "/node_modules/")).toBe(0);
    expect(await readFile(globalIgnore, "utf8")).toBe("node_modules/\n");
    expect(await g(ws, ["status", "--porcelain"])).toBe("");
    await g(ws, ["add", "-A"]);
    expect((await g(ws, ["diff", "--cached", "--name-only"])).trim()).toBe("");
  });

  it("tracked files unaffected: modifications still show/stage, force-add inside excluded dir still works", async () => {
    const { repo, ws } = await makeFixture();
    await provisionWorkspace({
      sourcePath: repo,
      workspacePath: ws,
      dependencyDirs: ["node_modules"],
      nodeModules: "private",
    });
    expect(countLine(await readExcludeIfAny(ws), "/node_modules/")).toBe(1);
    // Tracked README modification is still visible and stageable.
    await writeFile(join(ws, "README.md"), "tracked change\n");
    expect(await g(ws, ["status", "--porcelain"])).toContain("README.md");
    await g(ws, ["add", "-A"]);
    expect(await g(ws, ["diff", "--cached", "--name-only"])).toBe("README.md\n");
    await g(ws, ["reset", "-q"]);
    // A file explicitly force-added inside the excluded dir can still be versioned.
    await g(ws, ["add", "-f", "node_modules/dep/index.js"]);
    expect(await g(ws, ["diff", "--cached", "--name-only"])).toContain("node_modules/dep/index.js");
    await g(ws, ["reset", "-q"]);
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("readme\n");
  });

  it("removal of the provisioned tree does not follow symlinks or break source targets", async () => {
    const { repo, ws } = await makeFixture();
    await provisionWorkspace({
      sourcePath: repo,
      workspacePath: ws,
      dependencyDirs: ["node_modules"],
      nodeModules: "symlink",
    });
    expect((await lstat(join(ws, "node_modules/dep"))).isSymbolicLink()).toBe(true);
    await rm(join(ws, "node_modules"), { recursive: true, force: true });
    expect(await exists(join(ws, "node_modules"))).toBe(false);
    // Source tree and its contents survived intact through the entry symlinks.
    expect(await readFile(join(repo, "node_modules/dep/index.js"), "utf8")).toBe(
      "module.exports=1\n",
    );
    expect((await lstat(join(repo, "node_modules/linked-tool"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(repo, "node_modules/linked-tool"))).toBe("dep/index.js");
  });

  it("standalone created symlink not covered by a dir gets an exact anchored rule, once", async () => {
    const { ws } = await makeFixture();
    await symlink("README.md", join(ws, "standalone-link"));
    expect(await g(ws, ["status", "--porcelain"])).toContain("standalone-link");
    await ensureProvisionedPathsExcluded(ws, [{ path: "standalone-link", kind: "path" }]);
    await ensureProvisionedPathsExcluded(ws, [{ path: "standalone-link", kind: "path" }]);
    expect(await g(ws, ["status", "--porcelain"])).toBe("");
    await g(ws, ["add", "-A"]);
    expect((await g(ws, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    const exclude = await readExcludeIfAny(ws);
    expect(countLine(exclude, "/standalone-link")).toBe(1);
    expect(countLine(exclude, "# pi-workspaces: provisioned symlinks")).toBe(1);
  });

  it("special-character dependency dir name is escaped into a working rule", async () => {
    const { repo, ws } = await makeFixture();
    const special = "de[p]s #1";
    await writeAt(repo, `${special}/pkg/code.js`, "code\n");
    await symlink("code.js", join(repo, special, "pkg/alias.js"));
    const result = await provisionWorkspace({
      sourcePath: repo,
      workspacePath: ws,
      dependencyDirs: [special],
      nodeModules: "private",
    });
    expect(result.manifest.map((entry) => entry.path)).toEqual([special]);
    expect((await lstat(join(ws, special, "pkg/alias.js"))).isSymbolicLink()).toBe(true);
    expect(await g(ws, ["status", "--porcelain"])).toBe("");
    expect(await gTry(ws, ["check-ignore", "-q", "--", special])).not.toBeNull();
    const exclude = await readExcludeIfAny(ws);
    expect(countLine(exclude, "/de\\[p\\]s #1/")).toBe(1);
  });

  it("plain (non-git) workspace: provisioning still succeeds, guard is a no-op", async () => {
    const source = join(root, "plain-source");
    await writeAt(source, "package.json", PKG);
    await writeAt(source, "package-lock.json", LOCK);
    await writeAt(source, "node_modules/dep/index.js", "module.exports=1\n");
    const ws = join(root, "plain-ws");
    await mkdir(ws, { recursive: true });
    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: ws,
      nodeModules: "private",
    });
    const markerBytes = await readFile(join(ws, "node_modules", ".pi-workspaces-platform.json"));
    expect(result.manifest).toEqual([
      {
        strategy: "private",
        path: "node_modules",
        bytes: Buffer.byteLength("module.exports=1\n"),
        digest: await computeTreeDigest(join(ws, "node_modules"), "private"),
        marker: {
          path: "node_modules/.pi-workspaces-platform.json",
          sha256: createHash("sha256").update(markerBytes).digest("hex"),
        },
      },
    ]);
    expect(await readFile(join(ws, "node_modules/dep/index.js"), "utf8")).toBe(
      "module.exports=1\n",
    );
  });

  it("committed !/deps/ negation overrides local exclude: rejects git-exclude-failed, rolls back created deps, leaves no stageable artifacts", async () => {
    const { repo, ws } = await makeFixture("!/deps/\n");
    let error: unknown = null;
    try {
      await provisionWorkspace({ sourcePath: repo, workspacePath: ws, dependencyDirs: ["deps"] });
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "git-exclude-failed" });
    // The dependency dir/symlinks created by this call are rolled back; source tree intact.
    expect(await exists(join(ws, "deps"))).toBe(false);
    expect(await readFile(join(repo, "deps/pkg/code.js"), "utf8")).toBe("code\n");
    expect(await readFile(join(ws, ".gitignore"), "utf8")).toBe("!/deps/\n");
    await g(ws, ["add", "-A"]);
    expect(await g(ws, ["ls-files", "--", "deps"])).toBe("");
    expect((await g(ws, ["diff", "--cached", "--name-only"])).trim()).toBe("");
  });

  it.each([Buffer.from("# user rule\r\n/unrelated/"), Buffer.from("/caf\xe9/\n", "latin1")])(
    "multi-dir rollback restores exclude bytes (%j)",
    async (seed) => {
      const { repo, ws } = await makeFixture("!/deps/\n");
      await writeAt(repo, "a-deps/pkg/code.js", "a-code\n");
      // Pre-existing user rules in the common info/exclude must survive byte-for-byte.
      const excludePath = await infoExcludePath(ws);
      await mkdir(dirname(excludePath), { recursive: true });
      await writeFile(excludePath, seed);
      const excludeBefore = await readFile(excludePath);
      let error: unknown = null;
      try {
        await provisionWorkspace({
          sourcePath: repo,
          workspacePath: ws,
          dependencyDirs: ["a-deps", "deps"],
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ code: "git-exclude-failed" });
      // Both dirs created by this call are rolled back; source trees intact.
      expect(await exists(join(ws, "a-deps"))).toBe(false);
      expect(await exists(join(ws, "deps"))).toBe(false);
      expect(await readFile(join(repo, "a-deps/pkg/code.js"), "utf8")).toBe("a-code\n");
      expect(await readFile(join(repo, "deps/pkg/code.js"), "utf8")).toBe("code\n");
      // The earlier /a-deps/ append must not leak: common info/exclude is byte-identical.
      const excludeAfter = await readFile(excludePath);
      expect(excludeAfter.equals(excludeBefore)).toBe(true);
      expect(excludeAfter.toString("latin1")).not.toContain("/a-deps/");
      expect(excludeAfter.toString("latin1")).not.toContain(
        "# pi-workspaces: provisioned symlinks",
      );
      expect(await readFile(join(ws, ".gitignore"), "utf8")).toBe("!/deps/\n");
      await g(ws, ["add", "-A"]);
      expect(await g(ws, ["ls-files", "--", "a-deps", "deps"])).toBe("");
      expect((await g(ws, ["diff", "--cached", "--name-only"])).trim()).toBe("");
    },
  );

  it("allowlist symlink source is copied as a regular file, never a symlink (audit)", async () => {
    const { repo, ws } = await makeFixture();
    await writeAt(repo, "real.env", "SECRET=1\n");
    await symlink("real.env", join(repo, ".env"));
    const result = await provisionWorkspace({
      sourcePath: repo,
      workspacePath: ws,
      allowlist: [".env"],
      dependencyDirs: [],
    });
    expect(result.manifest).toEqual([
      {
        strategy: "copy",
        path: ".env",
        bytes: Buffer.byteLength("SECRET=1\n"),
        digest: createHash("sha256").update("SECRET=1\n").digest("hex"),
      },
    ]);
    const copied = join(ws, ".env");
    expect((await lstat(copied)).isSymbolicLink()).toBe(false);
    expect(await readFile(copied, "utf8")).toBe("SECRET=1\n");
  });
  it("writes UTF-8 dependency rules without rewriting existing exclude bytes", async () => {
    const { repo, ws } = await makeFixture();
    const dir = "café-deps";
    await writeAt(repo, `${dir}/source.js`, "export {};\n");
    const exclude = await infoExcludePath(ws);
    const seed = Buffer.from("/caf\xe9/\n", "latin1");
    await mkdir(dirname(exclude), { recursive: true });
    await writeFile(exclude, seed);

    await provisionWorkspace({ sourcePath: repo, workspacePath: ws, dependencyDirs: [dir] });

    expect((await lstat(join(ws, dir, "source.js"))).isSymbolicLink()).toBe(true);
    const after = await readFile(exclude);
    expect(after.subarray(0, seed.length)).toEqual(seed);
    expect(after.includes(Buffer.from(`/${dir}/\n`, "utf8"))).toBe(true);
    await g(ws, ["check-ignore", "-q", "--", dir]);
    await g(ws, ["add", "-A"]);
    expect(await g(ws, ["diff", "--cached", "--name-only"])).toBe("");
  });
});
