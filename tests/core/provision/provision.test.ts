import { createHash } from "node:crypto";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeTreeDigest,
  DEFAULT_PROVISIONING_ALLOWLIST,
  DEFAULT_PROVISIONING_DEPENDENCY_DIRS,
  PLATFORM_MARKER_FILE,
  ProvisionError,
  platformSignature,
  provisionWorkspace,
} from "../../../lib/provision/index.ts";
import { git } from "../git/helpers.ts";

const roots: string[] = [];

async function tempDir(prefix = "pi-ws-prov-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** The marker record provisioning should have written for a materialized dependency dir. */
async function markerRecordFor(workspaceDir: string, relativeDir: string) {
  const bytes = await readFile(join(workspaceDir, relativeDir, PLATFORM_MARKER_FILE));
  return {
    path: `${relativeDir}/${PLATFORM_MARKER_FILE}`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

async function writeAt(root: string, relativePath: string, content: string, mode?: number) {
  const target = join(root, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
  if (mode !== undefined) await chmod(target, mode);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function initRepo(repo: string): Promise<void> {
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
}

async function commitAll(repo: string, message: string): Promise<void> {
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "--allow-empty", "-m", message]);
}

describe("allowlisted local configuration", () => {
  it("copies only allowlisted files and preserves restrictive modes", async () => {
    const source = await tempDir();
    await writeAt(source, ".env", "TOP-SECRET-VALUE\n", 0o600);
    await writeAt(source, ".env.local", "other\n");
    await writeAt(source, "secret.txt", "ignored\n");
    await writeAt(source, "config/app.local.json", "{}\n");
    await writeAt(source, "config/app.json", "{}\n");

    const workspace = await tempDir();
    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      allowlist: [".env", "config/*.local.json"],
    });

    const copied = join(workspace, ".env");
    expect(await readFile(copied, "utf8")).toBe("TOP-SECRET-VALUE\n");
    expect((await stat(copied)).mode & 0o777).toBe(0o600);
    expect(await readFile(join(workspace, "config/app.local.json"), "utf8")).toBe("{}\n");
    expect(await exists(join(workspace, ".env.local"))).toBe(false);
    expect(await exists(join(workspace, "secret.txt"))).toBe(false);
    expect(await exists(join(workspace, "config/app.json"))).toBe(false);

    expect(result.manifest).toEqual([
      {
        strategy: "copy",
        path: ".env",
        bytes: Buffer.byteLength("TOP-SECRET-VALUE\n"),
        digest: createHash("sha256").update("TOP-SECRET-VALUE\n").digest("hex"),
      },
      {
        strategy: "copy",
        path: "config/app.local.json",
        bytes: Buffer.byteLength("{}\n"),
        digest: createHash("sha256").update("{}\n").digest("hex"),
      },
    ]);
    expect(result.bytesCopied).toBe(
      Buffer.byteLength("TOP-SECRET-VALUE\n") + Buffer.byteLength("{}\n"),
    );
  });

  it("produces a deterministic sorted manifest across runs", async () => {
    const source = await tempDir();
    await writeAt(source, ".env", "a\n");
    await writeAt(source, ".env.local", "bb\n");
    await writeAt(source, "config/app.local.json", "ccc\n");

    const first = await provisionWorkspace({
      sourcePath: source,
      workspacePath: await tempDir(),
      allowlist: ["config/app.local.json", ".env.local", ".env"],
    });
    const second = await provisionWorkspace({
      sourcePath: source,
      workspacePath: await tempDir(),
      allowlist: [".env", "config/app.local.json", ".env.local"],
    });

    expect(first.manifest.map((entry) => entry.path)).toEqual([
      ".env",
      ".env.local",
      "config/app.local.json",
    ]);
    expect(second.manifest).toEqual(first.manifest);
  });

  it("lets materialized source win over an allowlist copy of the same path", async () => {
    const source = await tempDir();
    await writeAt(source, ".env", "ignored-variant\n");
    const workspace = await tempDir();

    let materialized = false;
    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      allowlist: [".env"],
      materialize: async () => {
        materialized = true;
        await writeAt(workspace, ".env", "tracked-variant\n");
      },
    });

    expect(materialized).toBe(true);
    expect(await readFile(join(workspace, ".env"), "utf8")).toBe("tracked-variant\n");
    expect(result.manifest).toEqual([]);
  });

  it("skips allowlist entries that do not exist", async () => {
    const source = await tempDir();
    await writeAt(source, ".env", "a\n");
    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: await tempDir(),
      allowlist: [".env", ".env.missing"],
    });
    expect(result.manifest.map((entry) => entry.path)).toEqual([".env"]);
  });

  it("ships the documented expanded allowlist and dependency directory defaults", () => {
    expect([...DEFAULT_PROVISIONING_ALLOWLIST]).toEqual([
      ".env",
      ".env.*",
      ".npmrc",
      ".yarnrc",
      ".yarnrc.yml",
      ".pnpmrc",
      "config/master.key",
      "config/credentials/*.key",
      "GoogleService-Info.plist",
      "google-services.json",
    ]);
    expect([...DEFAULT_PROVISIONING_DEPENDENCY_DIRS]).toEqual([
      "node_modules",
      ".venv",
      "venv",
      "vendor",
      "target",
      "deps",
      "_build",
      ".build",
      ".gradle",
      ".terraform",
    ]);
  });

  it("defaults to copying the expanded ignored configuration allowlist privately", async () => {
    const source = await tempDir();
    await writeAt(source, ".env", "A=1\n", 0o600);
    await writeAt(source, ".env.local", "B=2\n");
    await writeAt(source, ".envrc", "C=3\n");
    await writeAt(source, ".npmrc", "registry=example\n", 0o600);
    await writeAt(source, ".yarnrc", "yarn\n");
    await writeAt(source, ".yarnrc.yml", "yarnPath: .yarn/releases/yarn.cjs\n");
    await writeAt(source, ".pnpmrc", "pnpm\n");
    await writeAt(source, "config/master.key", "MASTER=secret\n", 0o600);
    await writeAt(source, "config/credentials/prod.key", "KEY=secret\n", 0o600);
    await writeAt(source, "config/credentials/readme.txt", "not a key\n");
    await writeAt(source, "GoogleService-Info.plist", "<plist/>\n");
    await writeAt(source, "google-services.json", "{}\n");
    await writeAt(source, "unlisted.secret", "NO\n");

    const workspace = await tempDir();
    const result = await provisionWorkspace({ sourcePath: source, workspacePath: workspace });

    for (const [relativePath, content] of [
      [".env", "A=1\n"],
      [".env.local", "B=2\n"],
      [".npmrc", "registry=example\n"],
      [".yarnrc", "yarn\n"],
      [".yarnrc.yml", "yarnPath: .yarn/releases/yarn.cjs\n"],
      [".pnpmrc", "pnpm\n"],
      ["config/master.key", "MASTER=secret\n"],
      ["config/credentials/prod.key", "KEY=secret\n"],
      ["GoogleService-Info.plist", "<plist/>\n"],
      ["google-services.json", "{}\n"],
    ] as const) {
      expect(await readFile(join(workspace, relativePath), "utf8")).toBe(content);
      expect((await lstat(join(workspace, relativePath))).isSymbolicLink()).toBe(false);
    }
    expect((await stat(join(workspace, ".env"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(workspace, ".npmrc"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(workspace, "config/master.key"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(workspace, "config/credentials/prod.key"))).mode & 0o777).toBe(0o600);
    expect(await exists(join(workspace, ".envrc"))).toBe(false);
    expect(await exists(join(workspace, "config/credentials/readme.txt"))).toBe(false);
    expect(await exists(join(workspace, "unlisted.secret"))).toBe(false);
    expect(result.manifest.map((entry) => entry.path)).toEqual([
      ".env",
      ".env.local",
      ".npmrc",
      ".pnpmrc",
      ".yarnrc",
      ".yarnrc.yml",
      "GoogleService-Info.plist",
      "config/credentials/prod.key",
      "config/master.key",
      "google-services.json",
    ]);
  });
});

describe("allowlist containment", () => {
  it("rejects traversal, absolute and symlink-escape entries without leaking contents", async () => {
    const source = await tempDir();
    await writeAt(source, ".env", "TOP-SECRET-VALUE\n");
    const outside = await tempDir();
    await writeAt(outside, "outside.env", "OUTSIDE-SECRET\n");
    await symlink(join(outside, "outside.env"), join(source, "escape.env"));

    for (const entry of ["../outside.env", "/etc/passwd", "config/../../outside.env"]) {
      const error = await provisionWorkspace({
        sourcePath: source,
        workspacePath: await tempDir(),
        allowlist: [entry],
      }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ProvisionError);
    }

    const escaped = await provisionWorkspace({
      sourcePath: source,
      workspacePath: await tempDir(),
      allowlist: ["escape.env"],
    }).catch((thrown: unknown) => thrown);
    expect(escaped).toBeInstanceOf(ProvisionError);
    expect((escaped as Error).message).toContain("escape.env");
    expect((escaped as Error).message).not.toContain("OUTSIDE-SECRET");
    expect((escaped as Error).message).not.toContain("TOP-SECRET-VALUE");
  });

  it("does not copy node_modules or .git through the allowlist", async () => {
    const source = await tempDir();
    await writeAt(source, "node_modules/dep/index.js", "x\n");
    await writeAt(source, ".git/config", "x\n");
    for (const entry of ["node_modules", ".git"]) {
      const error = await provisionWorkspace({
        sourcePath: source,
        workspacePath: await tempDir(),
        allowlist: [entry],
      }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ProvisionError);
    }
  });
});

describe("multi-language dependency directories", () => {
  it("provisions ignored dependency dirs at any depth and skips empty dirs", async () => {
    const source = await tempDir();
    await initRepo(source);
    await writeAt(
      source,
      ".gitignore",
      "node_modules\n.venv\nvenv\nvendor\ntarget\ndeps\n_build\n.build\n.gradle\n.terraform\n",
    );
    await writeAt(source, "README.md", "fixture\n");
    await commitAll(source, "ignore rules");
    await writeAt(source, ".venv/bin/python", "python\n");
    await writeAt(source, "packages/app/.venv/bin/python", "nested python\n");
    await writeAt(source, "vendor/lib/code.go", "package lib\n");
    await symlink("lib/code.go", join(source, "vendor/tool"));
    await symlink("missing", join(source, "vendor/dangling"));
    await writeAt(source, "target/debug/app", "bin\n");
    await mkdir(join(source, "deps"));

    const workspace = await tempDir();
    const result = await provisionWorkspace({ sourcePath: source, workspacePath: workspace });

    expect(result.manifest.map((entry) => entry.path)).toEqual([
      ".venv",
      "packages/app/.venv",
      "target",
      "vendor",
    ]);
    for (const relativeDir of [".venv", "packages/app/.venv", "target", "vendor"]) {
      const dir = join(workspace, relativeDir);
      expect((await lstat(dir)).isSymbolicLink()).toBe(false);
      expect((await lstat(dir)).isDirectory()).toBe(true);
      const marker = JSON.parse(await readFile(join(dir, PLATFORM_MARKER_FILE), "utf8")) as {
        signature?: string;
        source?: string;
      };
      expect(marker).toEqual({ signature: platformSignature(), source: await realpath(source) });
      expect(await exists(join(source, relativeDir, PLATFORM_MARKER_FILE))).toBe(false);
    }
    expect((await lstat(join(workspace, ".venv/bin"))).isSymbolicLink()).toBe(true);
    expect(await realpath(join(workspace, ".venv/bin"))).toBe(
      await realpath(join(source, ".venv/bin")),
    );
    expect((await lstat(join(workspace, "vendor/tool"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(workspace, "vendor/tool"))).toBe("lib/code.go");
    expect(await readFile(join(workspace, "vendor/tool"), "utf8")).toBe("package lib\n");
    expect(await exists(join(workspace, "vendor/dangling"))).toBe(false);
    expect(await exists(join(workspace, "deps"))).toBe(false);
  });

  it("provisions nested monorepo node_modules at its relative path with symlink reuse", async () => {
    const source = await tempDir();
    const manifest = JSON.stringify({ name: "app", dependencies: { dep: "1.0.0" } }, null, 2);
    const lockfile = JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2);
    await initRepo(source);
    await writeAt(source, ".gitignore", "node_modules\n");
    await writeAt(source, "package.json", manifest);
    await writeAt(source, "package-lock.json", lockfile);
    await commitAll(source, "manifests");
    await writeAt(source, "packages/app/node_modules/dep/index.js", "module.exports=1\n");

    const workspace = await tempDir();
    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      materialize: async () => {
        await writeAt(workspace, "package.json", manifest);
        await writeAt(workspace, "package-lock.json", lockfile);
      },
    });

    const dir = join(workspace, "packages/app/node_modules");
    expect((await lstat(dir)).isSymbolicLink()).toBe(false);
    expect((await lstat(dir)).isDirectory()).toBe(true);
    const entry = join(dir, "dep");
    expect((await lstat(entry)).isSymbolicLink()).toBe(true);
    expect(await realpath(entry)).toBe(
      await realpath(join(source, "packages/app/node_modules/dep")),
    );
    expect(await readFile(join(entry, "index.js"), "utf8")).toBe("module.exports=1\n");
    expect(await exists(join(dir, PLATFORM_MARKER_FILE))).toBe(true);
    expect(await exists(join(source, "packages/app/node_modules", PLATFORM_MARKER_FILE))).toBe(
      false,
    );
    expect(result.manifest).toEqual([
      {
        strategy: "symlink",
        path: "packages/app/node_modules",
        digest: await computeTreeDigest(dir, "symlink"),
        marker: await markerRecordFor(workspace, "packages/app/node_modules"),
      },
    ]);
  });

  it("falls back to a private copy for a non-node dependency dir when validation fails", async () => {
    const source = await tempDir();
    const mismatched = JSON.stringify({ signature: "other-platform-other-arch-0" });
    await writeAt(source, `.venv/${PLATFORM_MARKER_FILE}`, mismatched);
    await writeAt(source, ".venv/bin/python", "python\n");
    const workspace = await tempDir();

    const result = await provisionWorkspace({ sourcePath: source, workspacePath: workspace });

    expect(["clone", "private"]).toContain(result.manifest[0]?.strategy);
    expect(result.manifest[0]).toMatchObject({ path: ".venv" });
    expect((await lstat(join(workspace, ".venv/bin/python"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(workspace, ".venv/bin/python"), "utf8")).toBe("python\n");
    const marker = JSON.parse(
      await readFile(join(workspace, ".venv", PLATFORM_MARKER_FILE), "utf8"),
    ) as { signature?: string };
    expect(marker.signature).toBe(platformSignature());
    expect(await readFile(join(source, `.venv/${PLATFORM_MARKER_FILE}`), "utf8")).toBe(mismatched);
  });

  it("honours dependencyDirs override and rejects unsafe basenames", async () => {
    const source = await tempDir();
    await writeAt(source, "node_modules/dep/index.js", "x\n");
    await writeAt(source, "vendor/pkg/a.go", "y\n");
    const workspace = await tempDir();

    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      dependencyDirs: ["vendor"],
    });

    expect(result.manifest.map((entry) => entry.path)).toEqual(["vendor"]);
    expect(await exists(join(workspace, "vendor/pkg"))).toBe(true);
    expect(await exists(join(workspace, "node_modules"))).toBe(false);

    for (const bad of ["..", "../vendor", "/abs/vendor", "a/b", "a\\b", "", ".", "foo..bar"]) {
      const error = await provisionWorkspace({
        sourcePath: source,
        workspacePath: await tempDir(),
        dependencyDirs: [bad],
      }).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(ProvisionError);
      expect((error as ProvisionError).code).toBe("invalid-dependency-dir");
    }

    const disabled = await provisionWorkspace({
      sourcePath: source,
      workspacePath: await tempDir(),
      dependencyDirs: [],
    });
    expect(disabled.manifest).toEqual([]);
  });

  it("skips empty dependency dirs and lets an existing destination win", async () => {
    const source = await tempDir();
    await mkdir(join(source, ".venv"));
    await writeAt(source, "vendor/lib/a.go", "source\n");
    const workspace = await tempDir();
    await writeAt(workspace, "vendor/custom.txt", "materialized\n");

    const result = await provisionWorkspace({ sourcePath: source, workspacePath: workspace });

    expect(result.manifest).toEqual([]);
    expect(await exists(join(workspace, ".venv"))).toBe(false);
    expect(await readFile(join(workspace, "vendor/custom.txt"), "utf8")).toBe("materialized\n");
    expect(await exists(join(workspace, "vendor/lib"))).toBe(false);
  });
});

describe("node_modules strategies", () => {
  it("private copy does not hardlink mutable files and records the applied strategy", async () => {
    const source = await tempDir();
    await writeAt(source, "node_modules/left-pad/index.js", "module.exports=1\n");
    const workspace = await tempDir();

    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "private",
    });

    const sourceFile = join(source, "node_modules/left-pad/index.js");
    const copiedFile = join(workspace, "node_modules/left-pad/index.js");
    const sourceStat = await stat(sourceFile);
    const copiedStat = await stat(copiedFile);
    expect(copiedStat.ino).not.toBe(sourceStat.ino);
    expect(copiedStat.nlink).toBe(1);

    const recordedDigest = await computeTreeDigest(join(workspace, "node_modules"), "private");
    await writeFile(copiedFile, "mutated\n");
    expect(await readFile(sourceFile, "utf8")).toBe("module.exports=1\n");
    expect(result.manifest).toEqual([
      {
        strategy: "private",
        path: "node_modules",
        bytes: Buffer.byteLength("module.exports=1\n"),
        digest: recordedDigest,
        marker: await markerRecordFor(workspace, "node_modules"),
      },
    ]);
    expect(await exists(join(source, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);
    const marker = JSON.parse(
      await readFile(join(workspace, "node_modules", PLATFORM_MARKER_FILE), "utf8"),
    ) as { signature?: string; source?: string };
    expect(marker).toEqual({ signature: platformSignature(), source: await realpath(source) });
  });

  it("explicit clone probes reflinks and falls back to a private copy", async () => {
    const source = await tempDir();
    await writeAt(source, "node_modules/left-pad/index.js", "module.exports=clone\n");
    const workspace = await tempDir();

    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "clone",
    });

    expect(["clone", "private"]).toContain(result.manifest[0]?.strategy);
    expect(result.manifest[0]).toMatchObject({ path: "node_modules" });
    const copiedFile = join(workspace, "node_modules/left-pad/index.js");
    expect(await readFile(copiedFile, "utf8")).toBe("module.exports=clone\n");
    expect((await stat(copiedFile)).nlink).toBe(1);
  });

  function reusableSource(): Promise<{ source: string; manifest: string; lockfile: string }> {
    return (async () => {
      const source = await tempDir();
      const manifest = JSON.stringify(
        { name: "app", dependencies: { "left-pad": "^1.3.0" } },
        null,
        2,
      );
      const lockfile = JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2);
      await writeAt(source, "package.json", manifest);
      await writeAt(source, "package-lock.json", lockfile);
      await writeAt(source, "node_modules/left-pad/index.js", "module.exports=1\n");
      return { source, manifest, lockfile };
    })();
  }

  it("falls back to a copy when lockfiles differ, leaving the source tree untouched", async () => {
    const { source, manifest } = await reusableSource();
    const workspace = await tempDir();
    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "symlink",
      materialize: async () => {
        await writeAt(workspace, "package.json", manifest);
        await writeAt(workspace, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
      },
    });

    expect(["clone", "private"]).toContain(result.manifest[0]?.strategy);
    expect(result.manifest[0]).toMatchObject({ path: "node_modules" });
    const modules = join(workspace, "node_modules");
    expect((await lstat(modules)).isSymbolicLink()).toBe(false);
    expect(await readFile(join(modules, "left-pad/index.js"), "utf8")).toBe("module.exports=1\n");
    expect(await exists(join(source, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);
  });

  it("creates a real node_modules directory with entry symlinks and a private marker", async () => {
    const { source, manifest, lockfile } = await reusableSource();
    await writeAt(source, "node_modules/@scope/pkg/index.js", "module.exports=scoped\n");
    await symlink("left-pad/index.js", join(source, "node_modules/linked-tool"));
    await symlink("pkg/index.js", join(source, "node_modules/@scope/alias"));
    const workspace = await tempDir();

    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "symlink",
      materialize: async () => {
        await writeAt(workspace, "package.json", manifest);
        await writeAt(workspace, "package-lock.json", lockfile);
      },
    });

    const modules = join(workspace, "node_modules");
    expect((await lstat(modules)).isSymbolicLink()).toBe(false);
    expect((await lstat(modules)).isDirectory()).toBe(true);

    const leftPad = join(modules, "left-pad");
    expect((await lstat(leftPad)).isSymbolicLink()).toBe(true);
    expect(await realpath(leftPad)).toBe(await realpath(join(source, "node_modules/left-pad")));
    expect(await readFile(join(leftPad, "index.js"), "utf8")).toBe("module.exports=1\n");

    const scope = join(modules, "@scope");
    expect((await lstat(scope)).isSymbolicLink()).toBe(false);
    expect((await lstat(scope)).isDirectory()).toBe(true);
    const scopedPackage = join(scope, "pkg");
    expect((await lstat(scopedPackage)).isSymbolicLink()).toBe(true);
    expect(await realpath(scopedPackage)).toBe(
      await realpath(join(source, "node_modules/@scope/pkg")),
    );

    // Raw relative symlink targets from the source tree are preserved verbatim.
    expect(await readlink(join(modules, "linked-tool"))).toBe("left-pad/index.js");
    expect(await readlink(join(scope, "alias"))).toBe("pkg/index.js");

    // The marker lives only in the new workspace's real node_modules, never in the source.
    expect(await exists(join(source, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);
    const marker = JSON.parse(await readFile(join(modules, PLATFORM_MARKER_FILE), "utf8")) as {
      signature?: string;
      source?: string;
    };
    expect(marker).toEqual({ signature: platformSignature(), source: await realpath(source) });
    expect(result.manifest).toEqual([
      {
        strategy: "symlink",
        path: "node_modules",
        digest: await computeTreeDigest(modules, "symlink"),
        marker: await markerRecordFor(workspace, "node_modules"),
      },
    ]);
  });

  it("maps reused relative dependencies through the new dependency tree", async () => {
    const { source, manifest, lockfile } = await reusableSource();
    await writeAt(source, "node_modules/.cache/pkg/index.js", "module.exports=alias\n");
    await symlink("node_modules/.cache", join(source, "local-deps"));
    await symlink("../local-deps/pkg", join(source, "node_modules/local"));
    const workspace = await tempDir();

    await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "symlink",
      materialize: async () => {
        await writeAt(workspace, "package.json", manifest);
        await writeAt(workspace, "package-lock.json", lockfile);
      },
    });

    const entry = join(workspace, "node_modules/local");
    expect((await lstat(entry)).isSymbolicLink()).toBe(true);
    expect(await realpath(entry)).toBe(await realpath(join(source, "node_modules/.cache/pkg")));
    expect(await readFile(join(entry, "index.js"), "utf8")).toBe("module.exports=alias\n");
    expect(await readlink(join(source, "node_modules/local"))).toBe("../local-deps/pkg");
    expect(await exists(join(source, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);
  });

  it("falls back when a declared dependency is missing from the source", async () => {
    const { source, manifest, lockfile } = await reusableSource();
    const workspace = await tempDir();
    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "symlink",
      materialize: async () => {
        await writeAt(
          workspace,
          "package.json",
          manifest.replace('"left-pad": "^1.3.0"', '"left-pad": "^1.3.0", "missing-dep": "1.0.0"'),
        );
        await writeAt(workspace, "package-lock.json", lockfile);
      },
    });

    expect(["clone", "private"]).toContain(result.manifest[0]?.strategy);
    expect(result.manifest[0]).toMatchObject({ path: "node_modules" });
    expect(await readFile(join(workspace, "node_modules/left-pad/index.js"), "utf8")).toBe(
      "module.exports=1\n",
    );
  });

  it("falls back when the source platform marker mismatches the current platform", async () => {
    const { source, manifest, lockfile } = await reusableSource();
    await writeAt(
      source,
      `node_modules/${PLATFORM_MARKER_FILE}`,
      JSON.stringify({ signature: "other-platform-other-arch-0", source }),
    );
    const workspace = await tempDir();

    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "symlink",
      materialize: async () => {
        await writeAt(workspace, "package.json", manifest);
        await writeAt(workspace, "package-lock.json", lockfile);
      },
    });

    expect(["clone", "private"]).toContain(result.manifest[0]?.strategy);
    const marker = JSON.parse(
      await readFile(join(workspace, "node_modules", PLATFORM_MARKER_FILE), "utf8"),
    ) as { signature?: string };
    expect(marker.signature).toBe(platformSignature());
    // The source marker is never rewritten.
    const sourceMarker = JSON.parse(
      await readFile(join(source, "node_modules", PLATFORM_MARKER_FILE), "utf8"),
    ) as { signature?: string };
    expect(sourceMarker.signature).toBe("other-platform-other-arch-0");
  });

  it("falls back when the source marker identity no longer resolves", async () => {
    const { source, manifest, lockfile } = await reusableSource();
    await writeAt(
      source,
      `node_modules/${PLATFORM_MARKER_FILE}`,
      JSON.stringify({
        signature: platformSignature(),
        source: join(source, "removed-worktree"),
      }),
    );
    const workspace = await tempDir();

    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "symlink",
      materialize: async () => {
        await writeAt(workspace, "package.json", manifest);
        await writeAt(workspace, "package-lock.json", lockfile);
      },
    });

    expect(["clone", "private"]).toContain(result.manifest[0]?.strategy);
    expect(await readFile(join(workspace, "node_modules/left-pad/index.js"), "utf8")).toBe(
      "module.exports=1\n",
    );
  });

  it("lets an existing destination tree win over any node_modules strategy", async () => {
    const source = await tempDir();
    await writeAt(source, "node_modules/left-pad/index.js", "source\n");
    const workspace = await tempDir();

    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "symlink",
      materialize: async () => {
        await writeAt(workspace, "node_modules/tracked/index.js", "materialized\n");
      },
    });

    expect(result.manifest).toEqual([]);
    expect(await readFile(join(workspace, "node_modules/tracked/index.js"), "utf8")).toBe(
      "materialized\n",
    );
    expect(await exists(join(workspace, "node_modules/left-pad"))).toBe(false);
    expect(await exists(join(workspace, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);
  });

  it("leaves no manifest entry when the source has no node_modules", async () => {
    const source = await tempDir();
    const workspace = await tempDir();
    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "symlink",
    });
    expect(result.manifest).toEqual([]);
    expect(result.bytesCopied).toBe(0);
    expect(await exists(join(workspace, "node_modules"))).toBe(false);
  });

  it("creates no node_modules or marker when the source dependency tree is empty", async () => {
    for (const nodeModules of ["symlink", "private", "clone"] as const) {
      const source = await tempDir();
      await writeAt(source, "package.json", JSON.stringify({ name: "app" }));
      await writeAt(source, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
      await mkdir(join(source, "node_modules"));
      const workspace = await tempDir();

      const result = await provisionWorkspace({
        sourcePath: source,
        workspacePath: workspace,
        nodeModules,
        materialize: async () => {
          await writeAt(workspace, "package.json", JSON.stringify({ name: "app" }));
          await writeAt(
            workspace,
            "package-lock.json",
            JSON.stringify({ lockfileVersion: 3, changed: true }),
          );
        },
      });

      expect(result).toEqual({ manifest: [], bytesCopied: 0 });
      expect(await exists(join(workspace, "node_modules"))).toBe(false);
      expect(await exists(join(source, "node_modules"))).toBe(true);
    }
  });
});
