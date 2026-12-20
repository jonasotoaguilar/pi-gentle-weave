import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultConfig, type WorkspaceConfig } from "../../../lib/config.ts";
import type { ProvisionManifestEntry } from "../../../lib/provision/index.ts";
import {
  computeTreeDigest,
  hasSharedOddTasks,
  isProvisionedArtifact,
  isProvisionedArtifactForWorkspace,
  nonProvisionedIgnoredPaths,
  PLATFORM_MARKER_FILE,
  platformSignature,
  provisionWorkspace,
  readProvisionManifest,
  writeProvisionManifest,
} from "../../../lib/provision/index.ts";

const roots: string[] = [];

async function tempDir(prefix = "pi-ws-artifacts-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

function config(patch: Partial<WorkspaceConfig["provisioning"]> = {}): WorkspaceConfig {
  return {
    ...defaultConfig,
    provisioning: { ...defaultConfig.provisioning, ...patch },
  };
}

const workspace = (path: string, gitAdminDir: string | null, primaryPath?: string) =>
  ({ path, gitAdminDir, primaryPath: primaryPath ?? null }) as never;

describe("provision manifest persistence format", () => {
  it("round-trips entries and source at <adminDir>/pi-workspaces/provision-manifest.json with version 2", async () => {
    const adminDir = await tempDir();
    const entries: ProvisionManifestEntry[] = [
      { strategy: "copy", path: ".env", bytes: 3 },
      { strategy: "symlink", path: "node_modules" },
      { strategy: "clone", path: "packages/app/node_modules", digest: "a".repeat(64) },
    ];

    await writeProvisionManifest(adminDir, entries, "/some/source");

    const raw = JSON.parse(
      await readFile(join(adminDir, "pi-workspaces", "provision-manifest.json"), "utf8"),
    ) as unknown;
    expect(raw).toEqual({ version: 2, entries, source: "/some/source" });
    expect(await readProvisionManifest(adminDir)).toEqual(entries);
  });

  it("reads null when no manifest exists, rejects a foreign version, and still reads version 1", async () => {
    const adminDir = await tempDir();
    expect(await readProvisionManifest(adminDir)).toBeNull();

    await mkdir(join(adminDir, "pi-workspaces"), { recursive: true });
    await writeFile(
      join(adminDir, "pi-workspaces", "provision-manifest.json"),
      JSON.stringify({ version: 99, entries: [] }),
    );
    expect(await readProvisionManifest(adminDir)).toBeNull();

    const entries: ProvisionManifestEntry[] = [{ strategy: "copy", path: ".env", bytes: 3 }];
    await writeFile(
      join(adminDir, "pi-workspaces", "provision-manifest.json"),
      JSON.stringify({ version: 1, entries }),
    );
    expect(await readProvisionManifest(adminDir)).toEqual(entries);
  });
});

describe("manifest-first predicate", () => {
  const entries: ProvisionManifestEntry[] = [
    { strategy: "copy", path: ".env", bytes: 3 },
    { strategy: "copy", path: "config/master.key", bytes: 4 },
    { strategy: "symlink", path: "node_modules" },
    { strategy: "private", path: "packages/app/node_modules" },
    { strategy: "clone", path: "vendor" },
  ];
  const cfg = config();

  it("matches entry paths exactly and anything inside an entry directory", () => {
    expect(isProvisionedArtifact(".env", { manifest: entries, config: cfg })).toBe(true);
    expect(isProvisionedArtifact("config/master.key", { manifest: entries, config: cfg })).toBe(
      true,
    );
    expect(isProvisionedArtifact("node_modules", { manifest: entries, config: cfg })).toBe(true);
    expect(
      isProvisionedArtifact("node_modules/dummy-dep/index.js", { manifest: entries, config: cfg }),
    ).toBe(true);
    expect(
      isProvisionedArtifact("packages/app/node_modules/.bin/tool", {
        manifest: entries,
        config: cfg,
      }),
    ).toBe(true);
    expect(isProvisionedArtifact("vendor/lib/code.go", { manifest: entries, config: cfg })).toBe(
      true,
    );
    expect(
      isProvisionedArtifact(`node_modules/${PLATFORM_MARKER_FILE}`, {
        manifest: entries,
        config: cfg,
      }),
    ).toBe(true);
  });

  it("is exact: config matches do not count when a manifest exists", () => {
    const sparse: ProvisionManifestEntry[] = [{ strategy: "copy", path: ".env", bytes: 3 }];
    // `.venv` would match the fallback, but the manifest is authoritative for this worktree.
    expect(isProvisionedArtifact(".venv/lib/python/x.py", { manifest: sparse, config: cfg })).toBe(
      false,
    );
    expect(isProvisionedArtifact("locals/notes.txt", { manifest: entries, config: cfg })).toBe(
      false,
    );
    expect(isProvisionedArtifact(".env.local", { manifest: entries, config: cfg })).toBe(false);
    expect(isProvisionedArtifact("node_modules2/x.js", { manifest: entries, config: cfg })).toBe(
      false,
    );
  });
});

describe("fallback predicate without a manifest", () => {
  const cfg = config({
    dependencyDirs: ["node_modules", ".venv", "custom_deps"],
    allowlist: [".env", ".env.*", "config/credentials/*.key", "local-conf"],
  });
  const opts = { manifest: null, config: cfg };

  it("covers dependency-dir basenames at any depth, including custom dirs", () => {
    for (const path of [
      "node_modules/dep/index.js",
      "packages/app/node_modules/dep/index.js",
      ".venv/lib/python3.12/site-packages/x.py",
      "services/api/custom_deps/pkg/mod.py",
      `packages/app/node_modules/${PLATFORM_MARKER_FILE}`,
      `custom_deps/${PLATFORM_MARKER_FILE}`,
    ]) {
      expect(isProvisionedArtifact(path, opts), path).toBe(true);
    }
  });

  it("covers allowlist copies with provisioning glob semantics", () => {
    for (const path of [
      ".env",
      ".env.local",
      "config/credentials/production.key",
      "local-conf/app.json",
    ]) {
      expect(isProvisionedArtifact(path, opts), path).toBe(true);
    }
    expect(isProvisionedArtifact("config/credentials/notes.txt", opts)).toBe(false);
    expect(isProvisionedArtifact(".envrc", opts)).toBe(false);
  });

  it("does not guess user content is provisioned", () => {
    for (const path of ["locals/notes.txt", "notes.txt", "src/local.key", "vendorish/x.go"]) {
      expect(isProvisionedArtifact(path, opts), path).toBe(false);
    }
  });

  it("uses the default dependency dirs when the config omits them", () => {
    const bare = config();
    delete bare.provisioning.dependencyDirs;
    expect(isProvisionedArtifact("target/debug/build/x.o", { manifest: null, config: bare })).toBe(
      true,
    );
    expect(isProvisionedArtifact(".terraform/modules/x.tf", { manifest: null, config: bare })).toBe(
      true,
    );
  });
});

describe("fail-closed per-worktree predicate (verifier findings)", () => {
  it("F1: a regular ignored file named like a dependency dir is user content, and a legacy real-file copy fails closed (D4)", async () => {
    const source = await tempDir();
    await mkdir(join(source, "target", "debug"), { recursive: true });
    await writeFile(join(source, "target", "debug", "x.o"), "obj\n");
    const cfg = config();

    // Regular file named `target` in the worktree: never a provisioned dependency dir.
    const fileWs = await tempDir();
    await writeFile(join(fileWs, "target"), "user notes\n");
    expect(
      await nonProvisionedIgnoredPaths(["target"], workspace(fileWs, null, source), cfg),
    ).toEqual(["target"]);

    // A legacy real-file dependency copy has neither a recorded digest nor the
    // symlink strategy's structural shape: it fails closed (supersedes the
    // pre-D4 mirror expectation).
    const dirWs = await tempDir();
    await mkdir(join(dirWs, "target", "debug"), { recursive: true });
    await writeFile(join(dirWs, "target", "debug", "x.o"), "obj\n");
    expect(
      await nonProvisionedIgnoredPaths(["target/debug/x.o"], workspace(dirWs, null, source), cfg),
    ).toEqual(["target/debug/x.o"]);
  });

  it("F2: a user file inside a manifest directory entry blocks unless the source mirrors it", async () => {
    const source = await tempDir();
    await mkdir(join(source, "vendor", "lib"), { recursive: true });
    await writeFile(join(source, "vendor", "lib", "code.go"), "package lib\n");
    const wsPath = await tempDir();
    await mkdir(join(wsPath, "vendor", "lib"), { recursive: true });
    await writeFile(join(wsPath, "vendor", "lib", "code.go"), "package lib\n");
    const adminDir = await tempDir();
    const pristineDigest = await computeTreeDigest(join(wsPath, "vendor"), "clone");
    const entries: ProvisionManifestEntry[] = [
      { strategy: "clone", path: "vendor", ...(pristineDigest ? { digest: pristineDigest } : {}) },
    ];
    await writeProvisionManifest(adminDir, entries, source);
    const cfg = config();
    expect(
      await nonProvisionedIgnoredPaths(
        ["vendor/lib/code.go"],
        workspace(wsPath, adminDir, source),
        cfg,
      ),
    ).toEqual([]);

    // Adding user content changes the tree digest, so placement under the entry no
    // longer matches the record for any path inside it (D2 supersedes the F2 split).
    await writeFile(join(wsPath, "vendor", "local-notes.txt"), "user notes\n");
    expect(
      await nonProvisionedIgnoredPaths(
        ["vendor/lib/code.go", "vendor/local-notes.txt"],
        workspace(wsPath, adminDir, source),
        cfg,
      ),
    ).toEqual(["vendor/lib/code.go", "vendor/local-notes.txt"]);
  });

  it("F2 fallback: a legacy config dependency dir with real files fails closed (D4)", async () => {
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "x.js"), "x\n");
    const wsPath = await tempDir();
    await mkdir(join(wsPath, "node_modules", "dep"), { recursive: true });
    await writeFile(join(wsPath, "node_modules", "dep", "x.js"), "x\n");
    await writeFile(join(wsPath, "node_modules", "local-notes.txt"), "user notes\n");
    const adminDir = await tempDir();
    const cfg = config();

    // No manifest and no symlink structure: even the mirrored file has no proof.
    expect(
      await nonProvisionedIgnoredPaths(
        ["node_modules/dep/x.js", "node_modules/local-notes.txt"],
        workspace(wsPath, adminDir, source),
        cfg,
      ),
    ).toEqual(["node_modules/dep/x.js", "node_modules/local-notes.txt"]);
  });

  it("F3: backslashes in paths are not rewritten to separators for allowlist matching", () => {
    const cfg = config({ allowlist: ["local-config/*/*.txt"] });
    expect(isProvisionedArtifact("local-config\\a/test.txt", { manifest: null, config: cfg })).toBe(
      false,
    );
    expect(isProvisionedArtifact("local-config/a/test.txt", { manifest: null, config: cfg })).toBe(
      true,
    );
  });
});

describe("content provenance (verifier pass 2)", () => {
  it("F1: an edited allowlisted copy is user content even at the recorded size; identical bytes are provisioned, missing is user content", async () => {
    const source = await tempDir();
    const copied = "SECRET=one\n";
    await writeFile(join(source, ".env"), copied);
    const wsPath = await tempDir();
    await writeFile(join(wsPath, ".env"), copied);
    const adminDir = await tempDir();
    await writeProvisionManifest(
      adminDir,
      [
        {
          strategy: "copy",
          path: ".env",
          bytes: Buffer.byteLength(copied),
          digest: createHash("sha256").update(copied).digest("hex"),
        },
      ],
      source,
    );
    const ws = workspace(wsPath, adminDir, source);
    const cfg = config();

    expect(await nonProvisionedIgnoredPaths([".env"], ws, cfg)).toEqual([]);
    // Same size, different bytes: the user edited the copy after provisioning.
    await writeFile(join(wsPath, ".env"), "SECRET=two\n");
    expect(await nonProvisionedIgnoredPaths([".env"], ws, cfg)).toEqual([".env"]);
    await rm(join(wsPath, ".env"));
    expect(await nonProvisionedIgnoredPaths([".env"], ws, cfg)).toEqual([".env"]);
  });

  it("F2: existence in the mirror source is not provenance — edited bytes block for manifest dirs, config allowlist and config dependency dirs", async () => {
    const source = await tempDir();
    await mkdir(join(source, "vendor", "lib"), { recursive: true });
    await writeFile(join(source, "vendor", "lib", "code.go"), "package lib\n");
    await mkdir(join(source, "local"), { recursive: true });
    await writeFile(join(source, "local", "default.cfg"), "primary=1\n");
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "x.js"), "x=1\n");
    const cfg = config({ allowlist: ["local/default.cfg"] });

    // Manifest path strictly inside a directory entry: proof is the recorded tree
    // digest, so the pristine tree passes and an edited file blocks (D2).
    const manifestWs = await tempDir();
    await mkdir(join(manifestWs, "vendor", "lib"), { recursive: true });
    await writeFile(join(manifestWs, "vendor", "lib", "code.go"), "package lib\n");
    const catalogDigest = await computeTreeDigest(join(manifestWs, "vendor"), "clone");
    const manifestAdmin = await tempDir();
    await writeProvisionManifest(
      manifestAdmin,
      [{ strategy: "clone", path: "vendor", ...(catalogDigest ? { digest: catalogDigest } : {}) }],
      source,
    );
    expect(
      await nonProvisionedIgnoredPaths(
        ["vendor/lib/code.go"],
        workspace(manifestWs, manifestAdmin, source),
        cfg,
      ),
    ).toEqual([]);
    await writeFile(join(manifestWs, "vendor", "lib", "code.go"), "package LIB\n");
    expect(
      await nonProvisionedIgnoredPaths(
        ["vendor/lib/code.go"],
        workspace(manifestWs, manifestAdmin, source),
        cfg,
      ),
    ).toEqual(["vendor/lib/code.go"]);
    await writeFile(join(manifestWs, "vendor", "lib", "code.go"), "package lib\n");
    expect(
      await nonProvisionedIgnoredPaths(
        ["vendor/lib/code.go"],
        workspace(manifestWs, manifestAdmin, source),
        cfg,
      ),
    ).toEqual([]);

    const fallbackAdmin = await tempDir(); // no manifest: configuration fallback
    // Configuration allowlist fallback: legacy `local/default.cfg` with different bytes.
    const allowWs = await tempDir();
    await mkdir(join(allowWs, "local"), { recursive: true });
    await writeFile(join(allowWs, "local", "default.cfg"), "primary=2\n");
    expect(
      await nonProvisionedIgnoredPaths(
        ["local/default.cfg"],
        workspace(allowWs, fallbackAdmin, source),
        cfg,
      ),
    ).toEqual(["local/default.cfg"]);
    // Identical bytes still fail closed for a legacy allowlist copy (D4): without a
    // recorded digest there is no provenance, only a live-source match.
    await writeFile(join(allowWs, "local", "default.cfg"), "primary=1\n");
    expect(
      await nonProvisionedIgnoredPaths(
        ["local/default.cfg"],
        workspace(allowWs, fallbackAdmin, source),
        cfg,
      ),
    ).toEqual(["local/default.cfg"]);

    // Configuration dependency-dir fallback: edited bytes inside the dir block.
    const depWs = await tempDir();
    await mkdir(join(depWs, "node_modules", "dep"), { recursive: true });
    await writeFile(join(depWs, "node_modules", "dep", "x.js"), "x=2\n");
    expect(
      await nonProvisionedIgnoredPaths(
        ["node_modules/dep/x.js"],
        workspace(depWs, fallbackAdmin, source),
        cfg,
      ),
    ).toEqual(["node_modules/dep/x.js"]);

    // Symlinked dependency entries resolve into the source: same content, provisioned.
    const linkedWs = await tempDir();
    await mkdir(join(linkedWs, "node_modules"), { recursive: true });
    await symlink(
      join(source, "node_modules", "dep"),
      join(linkedWs, "node_modules", "dep"),
      "dir",
    );
    expect(
      await nonProvisionedIgnoredPaths(
        ["node_modules/dep/x.js", "node_modules"],
        workspace(linkedWs, fallbackAdmin, source),
        cfg,
      ),
    ).toEqual([]);
  });

  it("F3: the provision predicate module owns the shared odd/tasks symlink decision", async () => {
    const primary = await tempDir();
    await mkdir(join(primary, "odd", "tasks"), { recursive: true });
    const wsPath = await tempDir();
    await mkdir(join(wsPath, "odd"), { recursive: true });
    await symlink(join(primary, "odd", "tasks"), join(wsPath, "odd", "tasks"), "dir");
    expect(await hasSharedOddTasks(wsPath, primary)).toBe(true);

    const elsewhere = await tempDir();
    await mkdir(join(elsewhere, "tasks"), { recursive: true });
    const foreignWs = await tempDir();
    await mkdir(join(foreignWs, "odd"), { recursive: true });
    await symlink(join(elsewhere, "tasks"), join(foreignWs, "odd", "tasks"), "dir");
    expect(await hasSharedOddTasks(foreignWs, primary)).toBe(false);

    const realWs = await tempDir();
    await mkdir(join(realWs, "odd", "tasks"), { recursive: true });
    expect(await hasSharedOddTasks(realWs, primary)).toBe(false);
  });
});

describe("exact provenance (verifier pass 3, R1-R4)", () => {
  it("R1: an allowlisted copy replaced by a symlink to an identical-bytes file is user content", async () => {
    const source = await tempDir();
    await mkdir(join(source, "locals"), { recursive: true });
    await writeFile(join(source, "locals", "config.txt"), "same bytes\n");
    const wsPath = await tempDir();
    await mkdir(join(wsPath, "locals"), { recursive: true });
    await writeFile(join(wsPath, "locals", "config.txt"), "same bytes\n");
    const adminDir = await tempDir();
    await writeProvisionManifest(
      adminDir,
      [
        {
          strategy: "copy",
          path: "locals/config.txt",
          bytes: 11,
          digest: createHash("sha256").update("same bytes\n").digest("hex"),
        },
      ],
      source,
    );
    const ws = workspace(wsPath, adminDir, source);
    const cfg = config();
    expect(await nonProvisionedIgnoredPaths(["locals/config.txt"], ws, cfg)).toEqual([]);

    const elsewhere = await tempDir();
    await writeFile(join(elsewhere, "config.txt"), "same bytes\n");
    await rm(join(wsPath, "locals", "config.txt"));
    await symlink(join(elsewhere, "config.txt"), join(wsPath, "locals", "config.txt"));
    expect(await nonProvisionedIgnoredPaths(["locals/config.txt"], ws, cfg)).toEqual([
      "locals/config.txt",
    ]);
  });

  it("R1/R4: a dependency entry replaced by a root symlink is user content (manifest and fallback)", async () => {
    const source = await tempDir();
    await mkdir(join(source, "vendor", "lib"), { recursive: true });
    await writeFile(join(source, "vendor", "lib", "code.go"), "package lib\n");
    const cfg = config();

    // Manifest: entry root is a symlink to the source dir, never a real directory,
    // so its tree digest cannot reproduce the recorded one.
    const manifestWs = await tempDir();
    await symlink(join(source, "vendor"), join(manifestWs, "vendor"), "dir");
    const adminDir = await tempDir();
    const sourceDigest = await computeTreeDigest(join(source, "vendor"), "clone");
    await writeProvisionManifest(
      adminDir,
      [{ strategy: "clone", path: "vendor", ...(sourceDigest ? { digest: sourceDigest } : {}) }],
      source,
    );
    expect(
      await nonProvisionedIgnoredPaths(
        ["vendor", "vendor/lib/code.go"],
        workspace(manifestWs, adminDir, source),
        cfg,
      ),
    ).toEqual(["vendor", "vendor/lib/code.go"]);

    // Fallback (no manifest): same root symlink to a user toolchain outside the primary.
    const toolchain = await tempDir();
    await mkdir(join(toolchain, "lib"), { recursive: true });
    await writeFile(join(toolchain, "lib", "code.go"), "package lib\n");
    const legacyWs = await tempDir();
    await symlink(toolchain, join(legacyWs, "vendor"), "dir");
    const legacyAdmin = await tempDir();
    expect(
      await nonProvisionedIgnoredPaths(
        ["vendor", "vendor/lib/code.go"],
        workspace(legacyWs, legacyAdmin, source),
        cfg,
      ),
    ).toEqual(["vendor", "vendor/lib/code.go"]);
  });

  it("R2: only a marker reproducing the recorded digest is provisioned; no record fails closed", async () => {
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "x.js"), "x\n");
    const markerBytes = `${JSON.stringify({ signature: "p", source }, null, 2)}\n`;
    const digest = createHash("sha256").update(markerBytes).digest("hex");
    const markerPath = `node_modules/${PLATFORM_MARKER_FILE}`;
    const cfg = config();

    const wsPath = await tempDir();
    await mkdir(join(wsPath, "node_modules", "dep"), { recursive: true });
    await writeFile(join(wsPath, "node_modules", "dep", "x.js"), "x\n");
    await writeFile(join(wsPath, "node_modules", PLATFORM_MARKER_FILE), markerBytes);
    const adminDir = await tempDir();
    const treeDigest = await computeTreeDigest(join(wsPath, "node_modules"), "private");
    await writeProvisionManifest(
      adminDir,
      [
        {
          strategy: "private",
          path: "node_modules",
          ...(treeDigest ? { digest: treeDigest } : {}),
          marker: { path: markerPath, sha256: digest },
        },
      ],
      source,
    );
    const ws = workspace(wsPath, adminDir, source);
    expect(await nonProvisionedIgnoredPaths([markerPath], ws, cfg)).toEqual([]);
    // Edited marker (replaced by notes) is user content.
    await writeFile(join(wsPath, "node_modules", PLATFORM_MARKER_FILE), "my notes\n");
    expect(await nonProvisionedIgnoredPaths([markerPath], ws, cfg)).toEqual([markerPath]);

    // A manifest without a marker record fails closed for the marker path, even
    // when the entry digest itself matches (D3 keeps the marker record check).
    const bareAdmin = await tempDir();
    await writeProvisionManifest(
      bareAdmin,
      [
        {
          strategy: "private",
          path: "node_modules",
          ...(treeDigest ? { digest: treeDigest } : {}),
        },
      ],
      source,
    );
    await writeFile(join(wsPath, "node_modules", PLATFORM_MARKER_FILE), markerBytes);
    expect(
      await nonProvisionedIgnoredPaths([markerPath], workspace(wsPath, bareAdmin, source), cfg),
    ).toEqual([markerPath]);
  });

  it("R3: inside a private entry kinds must mirror the source — dangling links pass, kind swaps block", async () => {
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "sub"), { recursive: true });
    await writeFile(join(source, "node_modules", "a.txt"), "a\n");
    await writeFile(join(source, "node_modules", "sub", "b.txt"), "b\n");
    await symlink("missing-target", join(source, "node_modules", "dangling"));
    await symlink("a.txt", join(source, "node_modules", "rel-link"));
    const wsPath = await tempDir();
    await mkdir(join(wsPath, "node_modules", "sub"), { recursive: true });
    await writeFile(join(wsPath, "node_modules", "a.txt"), "a\n");
    await writeFile(join(wsPath, "node_modules", "sub", "b.txt"), "b\n");
    await symlink("missing-target", join(wsPath, "node_modules", "dangling"));
    await symlink("a.txt", join(wsPath, "node_modules", "rel-link"));
    const adminDir = await tempDir();
    const pristineDigest = await computeTreeDigest(join(wsPath, "node_modules"), "private");
    await writeProvisionManifest(
      adminDir,
      [
        {
          strategy: "private",
          path: "node_modules",
          ...(pristineDigest ? { digest: pristineDigest } : {}),
        },
      ],
      source,
    );
    const ws = workspace(wsPath, adminDir, source);
    const cfg = config();
    const all = [
      "node_modules/a.txt",
      "node_modules/sub/b.txt",
      "node_modules/dangling",
      "node_modules/rel-link",
    ];
    expect(await nonProvisionedIgnoredPaths(all, ws, cfg)).toEqual([]);
    expect(await readlink(join(wsPath, "node_modules", "dangling"))).toBe("missing-target");

    // Kind change: regular file replaced by a symlink onto the source file.
    await rm(join(wsPath, "node_modules", "a.txt"));
    await symlink(join(source, "node_modules", "a.txt"), join(wsPath, "node_modules", "a.txt"));
    expect(await nonProvisionedIgnoredPaths(["node_modules/a.txt"], ws, cfg)).toEqual([
      "node_modules/a.txt",
    ]);
    // Dangling link retargeted at a different (still missing) target: user content.
    await rm(join(wsPath, "node_modules", "dangling"));
    await symlink("elsewhere-missing", join(wsPath, "node_modules", "dangling"));
    expect(await nonProvisionedIgnoredPaths(["node_modules/dangling"], ws, cfg)).toEqual([
      "node_modules/dangling",
    ]);
  });

  it("R4: fallback allowlist copies must be regular files, and copy-walk-excluded subtrees never count", async () => {
    const source = await tempDir();
    await mkdir(join(source, "locals", "node_modules"), { recursive: true });
    await mkdir(join(source, "locals", ".git"), { recursive: true });
    await writeFile(join(source, "locals", "notes.txt"), "notes\n");
    await writeFile(join(source, "locals", "node_modules", "user-notes.txt"), "user\n");
    await writeFile(join(source, "locals", ".git", "config"), "git\n");
    const cfg = config({ allowlist: ["locals/**"] });
    const adminDir = await tempDir(); // no manifest

    const wsPath = await tempDir();
    await mkdir(join(wsPath, "locals", "node_modules"), { recursive: true });
    await mkdir(join(wsPath, "locals", ".git"), { recursive: true });
    await writeFile(join(wsPath, "locals", "notes.txt"), "notes\n");
    await writeFile(join(wsPath, "locals", "node_modules", "user-notes.txt"), "user\n");
    await writeFile(join(wsPath, "locals", ".git", "config"), "git\n");
    const ws = workspace(wsPath, adminDir, source);
    expect(
      await nonProvisionedIgnoredPaths(
        ["locals/notes.txt", "locals/node_modules/user-notes.txt", "locals/.git/config"],
        ws,
        cfg,
      ),
    ).toEqual(["locals/notes.txt", "locals/node_modules/user-notes.txt", "locals/.git/config"]);

    // A fallback allowlist match backed by a symlink (identical bytes) is user content.
    const elsewhere = await tempDir();
    await writeFile(join(elsewhere, "notes.txt"), "notes\n");
    await rm(join(wsPath, "locals", "notes.txt"));
    await symlink(join(elsewhere, "notes.txt"), join(wsPath, "locals", "notes.txt"));
    expect(await nonProvisionedIgnoredPaths(["locals/notes.txt"], ws, cfg)).toEqual([
      "locals/notes.txt",
    ]);
  });
});

describe("recorded digest provenance (verifier pass 4, D1-D4)", () => {
  it("D1/D2: a private copy recorded at provision time still counts after the live source updates, and editing it to match the update blocks", async () => {
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "index.js"), "v1\n");
    const wsPath = await tempDir();
    const provisioned = await provisionWorkspace({
      sourcePath: source,
      workspacePath: wsPath,
      allowlist: [],
      nodeModules: "private",
    });
    const entry = provisioned.manifest.find((candidate) => candidate.path === "node_modules");
    expect(entry?.digest).toMatch(/^[0-9a-f]{64}$/);
    const adminDir = await tempDir();
    await writeProvisionManifest(adminDir, provisioned.manifest, source);
    const ws = workspace(wsPath, adminDir, source);
    const cfg = config();
    expect(await nonProvisionedIgnoredPaths(["node_modules/dep/index.js"], ws, cfg)).toEqual([]);

    await writeFile(join(source, "node_modules", "dep", "index.js"), "v2\n");
    expect(await nonProvisionedIgnoredPaths(["node_modules/dep/index.js"], ws, cfg)).toEqual([]);
    await writeFile(join(wsPath, "node_modules", "dep", "index.js"), "v2\n");
    expect(await nonProvisionedIgnoredPaths(["node_modules/dep/index.js"], ws, cfg)).toEqual([
      "node_modules/dep/index.js",
    ]);
  });

  it("D1/D2: a copy recorded at provision time survives a live source update but not an edit to the new bytes", async () => {
    const source = await tempDir();
    await writeFile(join(source, ".env"), "v1\n");
    const wsPath = await tempDir();
    const provisioned = await provisionWorkspace({
      sourcePath: source,
      workspacePath: wsPath,
      allowlist: [".env"],
      dependencyDirs: [],
    });
    const entry = provisioned.manifest.find((candidate) => candidate.path === ".env");
    expect(entry?.digest).toBe(createHash("sha256").update("v1\n").digest("hex"));
    const adminDir = await tempDir();
    await writeProvisionManifest(adminDir, provisioned.manifest, source);
    const ws = workspace(wsPath, adminDir, source);
    const cfg = config();
    expect(await nonProvisionedIgnoredPaths([".env"], ws, cfg)).toEqual([]);

    await writeFile(join(source, ".env"), "v2\n");
    expect(await nonProvisionedIgnoredPaths([".env"], ws, cfg)).toEqual([]);
    await writeFile(join(wsPath, ".env"), "v2\n");
    expect(await nonProvisionedIgnoredPaths([".env"], ws, cfg)).toEqual([".env"]);
  });

  it("D2: entries without a recorded digest fail closed even when the worktree matches the live source", async () => {
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "index.js"), "x\n");
    await writeFile(join(source, ".env"), "DUMMY=1\n");
    const wsPath = await tempDir();
    await mkdir(join(wsPath, "node_modules", "dep"), { recursive: true });
    await writeFile(join(wsPath, "node_modules", "dep", "index.js"), "x\n");
    await writeFile(join(wsPath, ".env"), "DUMMY=1\n");
    const adminDir = await tempDir();
    await writeProvisionManifest(
      adminDir,
      [
        { strategy: "private", path: "node_modules" },
        { strategy: "copy", path: ".env", bytes: 8 },
      ],
      source,
    );
    const cfg = config();
    expect(
      await nonProvisionedIgnoredPaths(
        ["node_modules", "node_modules/dep/index.js", ".env"],
        workspace(wsPath, adminDir, source),
        cfg,
      ),
    ).toEqual(["node_modules", "node_modules/dep/index.js", ".env"]);
  });

  it("D4: legacy worktrees get structural proof only — symlinked dep entries pass, real copies and allowlist copies fail closed", async () => {
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "index.js"), "x\n");
    await writeFile(join(source, ".env"), "DUMMY=1\n");
    const cfg = config();
    const adminDir = await tempDir(); // no manifest: legacy

    // Symlink strategy shape: a real dir whose top-level entry symlinks into the primary.
    const linkedWs = await tempDir();
    await mkdir(join(linkedWs, "node_modules"), { recursive: true });
    await symlink(
      join(source, "node_modules", "dep"),
      join(linkedWs, "node_modules", "dep"),
      "dir",
    );
    await writeFile(join(linkedWs, ".env"), "DUMMY=1\n");
    expect(
      await nonProvisionedIgnoredPaths(
        ["node_modules", "node_modules/dep", "node_modules/dep/index.js"],
        workspace(linkedWs, adminDir, source),
        cfg,
      ),
    ).toEqual([]);
    // The identical legacy allowlist copy has no recorded digest: fail closed.
    expect(
      await nonProvisionedIgnoredPaths([".env"], workspace(linkedWs, adminDir, source), cfg),
    ).toEqual([".env"]);

    // A legacy real-file dep copy (private/clone shape) fails closed.
    const copyWs = await tempDir();
    await mkdir(join(copyWs, "node_modules", "dep"), { recursive: true });
    await writeFile(join(copyWs, "node_modules", "dep", "index.js"), "x\n");
    expect(
      await nonProvisionedIgnoredPaths(
        ["node_modules", "node_modules/dep/index.js"],
        workspace(copyWs, adminDir, source),
        cfg,
      ),
    ).toEqual(["node_modules", "node_modules/dep/index.js"]);
  });

  it("S1: a legacy dependency dir linked straight into the primary checkout counts as provisioned", async () => {
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "index.js"), "x\n");
    const cfg = config();
    const adminDir = await tempDir(); // no manifest: legacy

    const linkedWs = await tempDir();
    await symlink(join(source, "node_modules"), join(linkedWs, "node_modules"), "dir");
    expect(
      await nonProvisionedIgnoredPaths(
        ["node_modules", "node_modules/dep", "node_modules/dep/index.js"],
        workspace(linkedWs, adminDir, source),
        cfg,
      ),
    ).toEqual([]);

    // A root link pointing anywhere else is user content.
    const foreign = await tempDir();
    await mkdir(join(foreign, "node_modules", "dep"), { recursive: true });
    await writeFile(join(foreign, "node_modules", "dep", "index.js"), "x\n");
    const foreignWs = await tempDir();
    await symlink(join(foreign, "node_modules"), join(foreignWs, "node_modules"), "dir");
    expect(
      await nonProvisionedIgnoredPaths(
        ["node_modules", "node_modules/dep/index.js"],
        workspace(foreignWs, adminDir, source),
        cfg,
      ),
    ).toEqual(["node_modules", "node_modules/dep/index.js"]);
  });

  it("D3: a legacy marker with an extra user field is not the exact provisioning bytes", async () => {
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "index.js"), "x\n");
    const wsPath = await tempDir();
    await mkdir(join(wsPath, "node_modules"), { recursive: true });
    await symlink(join(source, "node_modules", "dep"), join(wsPath, "node_modules", "dep"), "dir");
    const markerRel = `node_modules/${PLATFORM_MARKER_FILE}`;
    const exact = `${JSON.stringify({ signature: platformSignature(), source: await realpath(source) }, null, 2)}\n`;
    await writeFile(join(wsPath, "node_modules", PLATFORM_MARKER_FILE), exact);
    const ws = workspace(wsPath, await tempDir(), source);
    const cfg = config();
    expect(await nonProvisionedIgnoredPaths([markerRel], ws, cfg)).toEqual([]);

    const withNote = `${JSON.stringify({ signature: platformSignature(), source: await realpath(source), note: "user" }, null, 2)}\n`;
    await writeFile(join(wsPath, "node_modules", PLATFORM_MARKER_FILE), withNote);
    expect(await nonProvisionedIgnoredPaths([markerRel], ws, cfg)).toEqual([markerRel]);
  });
});

describe("per-worktree predicate", () => {
  it("loads the manifest beside the identity marker and otherwise falls back", async () => {
    const adminDir = await tempDir();
    const wsPath = await tempDir();
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "x.js"), "x\n");
    await mkdir(join(wsPath, "node_modules", "dep"), { recursive: true });
    await writeFile(join(wsPath, "node_modules", "dep", "x.js"), "x\n");
    const cfg = config();
    const treeDigest = await computeTreeDigest(join(wsPath, "node_modules"), "private");
    const entries: ProvisionManifestEntry[] = [
      { strategy: "private", path: "node_modules", ...(treeDigest ? { digest: treeDigest } : {}) },
    ];
    await writeProvisionManifest(adminDir, entries, source);
    const ws = workspace(wsPath, adminDir, source);

    expect(await isProvisionedArtifactForWorkspace("node_modules/dep/x.js", ws, cfg)).toBe(true);
    // Manifest is authoritative: a fallback-only dir is user content for this worktree.
    expect(await isProvisionedArtifactForWorkspace(".venv/x.py", ws, cfg)).toBe(false);
    expect(
      await nonProvisionedIgnoredPaths(["node_modules/dep/x.js", "locals/notes.txt"], ws, cfg),
    ).toEqual(["locals/notes.txt"]);
  });

  it("falls back to configuration for a worktree with no manifest: legacy copies fail closed (D4)", async () => {
    const adminDir = await tempDir();
    const wsPath = await tempDir();
    const source = await tempDir();
    await mkdir(join(source, "node_modules", "dep"), { recursive: true });
    await writeFile(join(source, "node_modules", "dep", "x.js"), "x\n");
    await writeFile(join(source, ".env.local"), "DUMMY=1\n");
    await mkdir(join(wsPath, "node_modules", "dep"), { recursive: true });
    await writeFile(join(wsPath, "node_modules", "dep", "x.js"), "x\n");
    await writeFile(join(wsPath, ".env.local"), "DUMMY=1\n");
    const cfg = config();
    const ws = workspace(wsPath, adminDir, source);

    // A real-file dep copy and an allowlist copy carry no recorded digest and no
    // symlink structure, so legacy proof fails closed for both (D4 supersedes the
    // earlier mirror-based fallback expectations).
    expect(await isProvisionedArtifactForWorkspace("node_modules/dep/x.js", ws, cfg)).toBe(false);
    expect(await isProvisionedArtifactForWorkspace(".env.local", ws, cfg)).toBe(false);
    expect(await isProvisionedArtifactForWorkspace("locals/notes.txt", ws, cfg)).toBe(false);
  });
});
