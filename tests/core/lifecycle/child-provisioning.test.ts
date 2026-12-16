import { existsSync } from "node:fs";
import { chmod, lstat, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChildWorkspace, createRootWorkspace } from "../../../lib/lifecycle/index.ts";
import {
  PLATFORM_MARKER_FILE,
  ProvisionError,
  platformSignature,
} from "../../../lib/provision/index.ts";
import type { WorkspaceRecord } from "../../../lib/types.ts";
import { commitAll, readText, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle, testConfig, worktreeFacts } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

function requireChild(child: WorkspaceRecord | null): WorkspaceRecord {
  if (child === null) throw new Error("expected a child workspace");
  return child;
}

async function createWorkerChild(
  parent: WorkspaceRecord,
  config = h.config,
): Promise<WorkspaceRecord> {
  const delegation = h.registry.delegations.create({
    role: "worker",
    parentWorkspaceId: parent.id,
  });
  return requireChild(
    await createChildWorkspace(
      h.context({
        config,
        parentWorkspaceId: parent.id,
        role: "worker",
        delegationId: delegation.id,
      }),
    ),
  );
}

describe("child workspace provisioning", () => {
  it("copies allowlisted ignored files by default and never copies unlisted ones", async () => {
    await writeFileAt(h.repo, ".gitignore", ".env\n.env.*\nunlisted.local\nnode_modules\n");
    await commitAll(h.repo, "ignore rules");
    const parent = await createRootWorkspace(h.context());
    await writeFileAt(parent.path, ".env", "DUMMY=allowlisted\n");
    await writeFileAt(parent.path, ".env.local", "DUMMY=local\n");
    await writeFileAt(parent.path, "unlisted.local", "DUMMY=unlisted\n");

    const child = await createWorkerChild(parent);

    expect(await readText(child.path, ".env")).toBe("DUMMY=allowlisted\n");
    expect(await readText(child.path, ".env.local")).toBe("DUMMY=local\n");
    expect(existsSync(join(child.path, "unlisted.local"))).toBe(false);
    // The parent keeps its local configuration.
    expect(await readText(parent.path, ".env")).toBe("DUMMY=allowlisted\n");
    expect(await readText(parent.path, "unlisted.local")).toBe("DUMMY=unlisted\n");
  });

  it("copies the expanded allowlist privately and discovers nested dependency dirs from the parent", async () => {
    await writeFileAt(
      h.repo,
      ".gitignore",
      ".env\n.npmrc\nconfig/master.key\nnode_modules\npackages/*/node_modules\nvendor\n",
    );
    await writeFileAt(
      h.repo,
      "package.json",
      JSON.stringify({ name: "fixture", dependencies: { "dummy-dep": "1.0.0" } }),
    );
    await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(h.repo, "ignore rules and manifests");
    const parent = await createRootWorkspace(h.context());
    await writeFileAt(parent.path, ".npmrc", "registry=parent\n");
    await chmod(join(parent.path, ".npmrc"), 0o600);
    await writeFileAt(parent.path, "config/master.key", "MASTER=parent\n");
    await chmod(join(parent.path, "config/master.key"), 0o600);
    await writeFileAt(parent.path, "packages/app/node_modules/dep/index.js", "module.exports=1;\n");
    await writeFileAt(parent.path, "vendor/lib/code.go", "package lib\n");

    const child = await createWorkerChild(parent);

    expect(await readText(child.path, ".npmrc")).toBe("registry=parent\n");
    expect((await lstat(join(child.path, ".npmrc"))).isSymbolicLink()).toBe(false);
    expect((await stat(join(child.path, ".npmrc"))).mode & 0o777).toBe(0o600);
    expect(await readText(child.path, "config/master.key")).toBe("MASTER=parent\n");
    expect((await lstat(join(child.path, "config/master.key"))).isSymbolicLink()).toBe(false);

    const nested = join(child.path, "packages/app/node_modules");
    expect((await lstat(nested)).isSymbolicLink()).toBe(false);
    expect((await lstat(nested)).isDirectory()).toBe(true);
    expect((await lstat(join(nested, "dep"))).isSymbolicLink()).toBe(true);
    expect(await realpath(join(nested, "dep"))).toBe(
      await realpath(join(parent.path, "packages/app/node_modules/dep")),
    );
    expect(await readFile(join(nested, "dep/index.js"), "utf8")).toBe("module.exports=1;\n");
    expect(existsSync(join(nested, PLATFORM_MARKER_FILE))).toBe(true);
    expect(existsSync(join(parent.path, "packages/app/node_modules", PLATFORM_MARKER_FILE))).toBe(
      false,
    );
    expect((await lstat(join(child.path, "vendor/lib"))).isSymbolicLink()).toBe(true);
    // The parent local configuration and dependency trees are untouched.
    expect(await readText(parent.path, ".npmrc")).toBe("registry=parent\n");
    expect(existsSync(join(parent.path, "vendor/lib", PLATFORM_MARKER_FILE))).toBe(false);
  });

  it("copies dependencies privately when configured", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules\n");
    await commitAll(h.repo, "ignore rules");
    const config = testConfig({ provisioning: { nodeModules: "private" } });
    const parent = await createRootWorkspace(h.context({ config }));
    await writeFileAt(parent.path, "node_modules/dummy-dep/index.js", "module.exports = 1;\n");

    const child = await createWorkerChild(parent, config);

    const copied = join(child.path, "node_modules/dummy-dep/index.js");
    expect(await readFile(copied, "utf8")).toBe("module.exports = 1;\n");
    expect((await lstat(join(child.path, "node_modules"))).isSymbolicLink()).toBe(false);
    // The marker is written only in the new tree, never in the source.
    const marker = JSON.parse(
      await readFile(join(child.path, "node_modules", PLATFORM_MARKER_FILE), "utf8"),
    ) as { signature?: string };
    expect(marker.signature).toBe(platformSignature());
    expect(existsSync(join(parent.path, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);
    // Copying never mutates the source dependency tree.
    expect(await readText(parent.path, "node_modules/dummy-dep/index.js")).toBe(
      "module.exports = 1;\n",
    );
    expect((await lstat(join(parent.path, "node_modules"))).isSymbolicLink()).toBe(false);
  });

  it("reuses the parent dependencies through a real directory of entry symlinks by default", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules\n");
    await writeFileAt(
      h.repo,
      "package.json",
      JSON.stringify({ name: "fixture", dependencies: { "dummy-dep": "1.0.0" } }),
    );
    await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(h.repo, "dependency manifests");
    const parent = await createRootWorkspace(h.context());
    await writeFileAt(
      parent.path,
      `node_modules/${PLATFORM_MARKER_FILE}`,
      JSON.stringify({ signature: platformSignature() }),
    );
    await writeFileAt(parent.path, "node_modules/dummy-dep/index.js", "module.exports = 2;\n");

    const child = await createWorkerChild(parent);

    const modules = join(child.path, "node_modules");
    expect((await lstat(modules)).isSymbolicLink()).toBe(false);
    expect((await lstat(modules)).isDirectory()).toBe(true);
    const entry = join(modules, "dummy-dep");
    expect((await lstat(entry)).isSymbolicLink()).toBe(true);
    expect(await realpath(entry)).toBe(await realpath(join(parent.path, "node_modules/dummy-dep")));
    expect(await readFile(join(entry, "index.js"), "utf8")).toBe("module.exports = 2;\n");
    const marker = JSON.parse(await readFile(join(modules, PLATFORM_MARKER_FILE), "utf8")) as {
      signature?: string;
      source?: string;
    };
    expect(marker).toEqual({
      signature: platformSignature(),
      source: await realpath(parent.path),
    });
    // The parent marker is neither rewritten nor duplicated into the source tree.
    expect(await readText(parent.path, `node_modules/${PLATFORM_MARKER_FILE}`)).toBe(
      JSON.stringify({ signature: platformSignature() }),
    );
  });

  it("falls back to a copy when parent dependency reuse validation fails", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules\n");
    await writeFileAt(
      h.repo,
      "package.json",
      JSON.stringify({ name: "fixture", dependencies: { "dummy-dep": "1.0.0" } }),
    );
    await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(h.repo, "dependency manifests");
    const parent = await createRootWorkspace(h.context());
    const mismatched = JSON.stringify({ signature: "other-platform-other-arch-0" });
    await writeFileAt(parent.path, `node_modules/${PLATFORM_MARKER_FILE}`, mismatched);
    await writeFileAt(parent.path, "node_modules/dummy-dep/index.js", "module.exports = 3;\n");

    const child = await createWorkerChild(parent);

    expect(child.creationState).toBe("created");
    const copied = join(child.path, "node_modules/dummy-dep/index.js");
    expect(await readFile(copied, "utf8")).toBe("module.exports = 3;\n");
    expect((await lstat(join(child.path, "node_modules/dummy-dep"))).isSymbolicLink()).toBe(false);
    const marker = JSON.parse(
      await readFile(join(child.path, "node_modules", PLATFORM_MARKER_FILE), "utf8"),
    ) as { signature?: string };
    expect(marker.signature).toBe(platformSignature());
    expect(await readText(parent.path, `node_modules/${PLATFORM_MARKER_FILE}`)).toBe(mismatched);
  });

  it("marks the child failed when provisioning fails, leaving the parent untouched", async () => {
    await writeFileAt(h.repo, ".gitignore", ".env\n");
    await commitAll(h.repo, "ignore rules");
    const parent = await createRootWorkspace(h.context());
    const config = testConfig({ provisioning: { allowlist: [".env", "../escape"] } });
    await writeFileAt(parent.path, ".env", "DUMMY=allowlisted\n");
    const delegation = h.registry.delegations.create({
      role: "worker",
      parentWorkspaceId: parent.id,
    });
    const before = await worktreeFacts(parent.path);

    const error = await createChildWorkspace(
      h.context({
        config,
        parentWorkspaceId: parent.id,
        role: "worker",
        delegationId: delegation.id,
      }),
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ProvisionError);
    expect((error as ProvisionError).code).toBe("invalid-allowlist-entry");
    expect((error as Error).message).toContain("../escape");
    const failed = h.registry.workspaces.list({ creationState: "failed" });
    expect(failed).toHaveLength(1);
    expect(
      h.registry.workspaces.list({ parentWorkspaceId: parent.id, creationState: "created" }),
    ).toHaveLength(0);
    expect(h.registry.delegations.get(delegation.id)?.childWorkspaceId).toBeNull();
    const journal = h.registry.journal.list({ operation: "workspace_child_create" }).at(-1);
    expect(journal?.state).toBe("failed");
    expect(String((journal?.payload as { error?: unknown } | null)?.error)).toContain("../escape");
    // A partially provisioned directory is never reported created, and nothing already on disk is
    // deleted: the failed record stays recoverable.
    const record = failed[0] as WorkspaceRecord;
    expect(record.creationState).toBe("failed");
    expect(existsSync(record.path)).toBe(true);
    expect(await readText(record.path, ".env")).toBe("DUMMY=allowlisted\n");
    const after = await worktreeFacts(parent.path);
    expect(after.status).toBe(before.status);
    expect(after.head).toBe(before.head);
    expect(after.index.equals(before.index)).toBe(true);
    expect(await readText(parent.path, ".env")).toBe("DUMMY=allowlisted\n");
  });
});
