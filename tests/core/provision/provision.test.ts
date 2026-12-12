import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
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
  ProvisionError,
  platformSignature,
  provisionWorkspace,
} from "../../../src/core/provision/index.ts";

const roots: string[] = [];

async function tempDir(prefix = "pi-ws-prov-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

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
      { strategy: "copy", path: ".env", bytes: Buffer.byteLength("TOP-SECRET-VALUE\n") },
      {
        strategy: "copy",
        path: "config/app.local.json",
        bytes: Buffer.byteLength("{}\n"),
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

describe("node_modules strategies", () => {
  it("private copy does not hardlink mutable files", async () => {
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

    await writeFile(copiedFile, "mutated\n");
    expect(await readFile(sourceFile, "utf8")).toBe("module.exports=1\n");
    expect(result.manifest).toEqual([
      { strategy: "private", path: "node_modules", bytes: Buffer.byteLength("module.exports=1\n") },
    ]);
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
      await writeAt(
        source,
        "node_modules/.pi-workspaces-platform.json",
        JSON.stringify({ signature: platformSignature() }),
      );
      await writeAt(source, "node_modules/left-pad/index.js", "module.exports=1\n");
      return { source, manifest, lockfile };
    })();
  }

  it("refuses symlink reuse when lockfiles differ", async () => {
    const { source, manifest } = await reusableSource();
    const workspace = await tempDir();
    const error = await provisionWorkspace({
      sourcePath: source,
      workspacePath: workspace,
      nodeModules: "symlink",
      materialize: async () => {
        await writeAt(workspace, "package.json", manifest);
        await writeAt(workspace, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
      },
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ProvisionError);
    expect((error as Error).message).toContain("lockfile");
    expect(await exists(join(workspace, "node_modules"))).toBe(false);
  });

  it("creates a validated symlink reuse when the layout validates", async () => {
    const { source, manifest, lockfile } = await reusableSource();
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

    const link = join(workspace, "node_modules");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await realpath(link)).toBe(await realpath(join(source, "node_modules")));
    expect(result.manifest).toEqual([{ strategy: "symlink", path: "node_modules" }]);
  });

  it("refuses symlink reuse when a declared dependency is missing from the source", async () => {
    const { source, manifest, lockfile } = await reusableSource();
    const workspace = await tempDir();
    const error = await provisionWorkspace({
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
    }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ProvisionError);
    expect((error as Error).message).toContain("missing-dep");
  });

  it("leaves no manifest entry when the source has no node_modules", async () => {
    const source = await tempDir();
    const result = await provisionWorkspace({
      sourcePath: source,
      workspacePath: await tempDir(),
      nodeModules: "private",
    });
    expect(result.manifest).toEqual([]);
    expect(result.bytesCopied).toBe(0);
  });
});
