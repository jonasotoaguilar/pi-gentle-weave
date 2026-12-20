import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createChildWorkspace,
  createOrReuseOddWorkspace,
  createRootWorkspace,
  createSubWorkspace,
} from "../../../lib/lifecycle/index.ts";
import type { ProvisionManifestEntry } from "../../../lib/provision/index.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { commitAll, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle, testConfig } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

/** Seed the primary checkout with ignored provisionables: an env file and a dependency tree. */
async function seedPrimary(): Promise<void> {
  await writeFileAt(h.repo, ".gitignore", ".env\nnode_modules\ncustom_deps\n");
  await writeFileAt(h.repo, "package.json", JSON.stringify({ name: "fixture" }));
  await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
  await commitAll(h.repo, "ignore rules and manifests");
  await writeFileAt(h.repo, ".env", "DUMMY=primary\n");
  await writeFileAt(h.repo, "node_modules/dummy-dep/index.js", "module.exports = 1;\n");
  await writeFileAt(h.repo, "custom_deps/lib/code.py", "x = 1\n");
}

interface ProvisionManifestFile {
  version: number;
  entries: ProvisionManifestEntry[];
  source: string | null;
}

async function readManifest(workspace: WorkspaceRecord): Promise<ProvisionManifestFile> {
  if (workspace.gitAdminDir === null) throw new Error("workspace has no admin dir");
  return JSON.parse(
    await readFile(join(workspace.gitAdminDir, "pi-workspaces", "provision-manifest.json"), "utf8"),
  ) as ProvisionManifestFile;
}

function pathsOf(manifest: ProvisionManifestFile): string[] {
  return manifest.entries.map((entry) => entry.path);
}

describe("persisted provision manifest", () => {
  it("is written for a root workspace beside the identity marker", async () => {
    await seedPrimary();

    const workspace = await createRootWorkspace(h.context());

    const manifest = await readManifest(workspace);
    expect(manifest.version).toBe(2);
    expect(manifest.source).toBe(h.repo);
    expect(pathsOf(manifest)).toContain(".env");
    expect(pathsOf(manifest)).toContain("node_modules");
    // `custom_deps` is not in the default dependency dirs, so it is not provisioned here.
    expect(pathsOf(manifest)).not.toContain("custom_deps");
    // The dependency entry records its generated platform marker and its sha256 at provision time.
    const nodeModulesEntry = manifest.entries.find((entry) => entry.path === "node_modules");
    const markerBytes = await readFile(
      join(workspace.path, "node_modules", ".pi-workspaces-platform.json"),
    );
    expect(nodeModulesEntry?.marker).toEqual({
      path: "node_modules/.pi-workspaces-platform.json",
      sha256: createHash("sha256").update(markerBytes).digest("hex"),
    });
    // Every recorded entry carries the content identity provisioning wrote (D1).
    expect(nodeModulesEntry?.digest).toMatch(/^[0-9a-f]{64}$/);
    const envEntry = manifest.entries.find((entry) => entry.path === ".env");
    expect(envEntry?.digest).toBe(createHash("sha256").update("DUMMY=primary\n").digest("hex"));
  });

  it("is written for an ODD workspace", async () => {
    await seedPrimary();

    const { workspace } = await createOrReuseOddWorkspace(
      h.context({ oddPath: "odd/tasks/my-feature.md", oddTitle: "My Feature" }),
    );

    const manifest = await readManifest(workspace);
    expect(manifest.version).toBe(2);
    expect(pathsOf(manifest)).toContain(".env");
    expect(pathsOf(manifest)).toContain("node_modules");
  });

  it("is written for a delegated child workspace", async () => {
    await seedPrimary();
    const parent = await createRootWorkspace(h.context());
    await writeFileAt(parent.path, ".env", "DUMMY=parent\n");
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });

    const child = await createChildWorkspace(
      h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
    );
    if (child === null) throw new Error("expected a child workspace");

    const manifest = await readManifest(child);
    expect(manifest.version).toBe(2);
    expect(manifest.source).toBe(parent.path);
    expect(pathsOf(manifest)).toContain(".env");
    expect(pathsOf(manifest)).toContain("node_modules");
  });

  it("is written for a sub-workspace", async () => {
    await seedPrimary();
    const parent = await createRootWorkspace(h.context());
    await writeFileAt(parent.path, ".env", "DUMMY=parent\n");
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });

    const child = await createSubWorkspace(
      h.context({ parentWorkspaceId: parent.id, role: "worker", delegationId: delegation.id }),
    );
    if (child === null) throw new Error("expected a sub-workspace");

    const manifest = await readManifest(child);
    expect(manifest.version).toBe(2);
    expect(manifest.source).toBe(parent.path);
    expect(pathsOf(manifest)).toContain(".env");
    expect(pathsOf(manifest)).toContain("node_modules");
  });

  it("records the footprint of a non-default effective provisioning config", async () => {
    await seedPrimary();
    const config = testConfig({
      provisioning: {
        nodeModules: "private",
        dependencyDirs: ["custom_deps"],
        allowlist: [".env"],
      },
    });

    const workspace = await createRootWorkspace(h.context({ config }));

    const manifest = await readManifest(workspace);
    expect(pathsOf(manifest)).toContain(".env");
    expect(pathsOf(manifest)).toContain("custom_deps");
    expect(manifest.entries.find((entry) => entry.path === "custom_deps")?.strategy).toBe(
      "private",
    );
    // node_modules is not in the effective dependency dirs, so it is not provisioned.
    expect(pathsOf(manifest)).not.toContain("node_modules");
  });
});
