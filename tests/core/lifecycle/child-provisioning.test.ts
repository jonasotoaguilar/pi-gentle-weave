import { existsSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createChildWorkspace, createRootWorkspace } from "../../../src/core/lifecycle/index.ts";
import { ProvisionError, platformSignature } from "../../../src/core/provision/index.ts";
import type { WorkspaceRecord } from "../../../src/core/types.ts";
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
  it("copies allowlisted ignored files and never copies unlisted ones", async () => {
    await writeFileAt(h.repo, ".gitignore", ".env\nunlisted.local\nnode_modules\n");
    await commitAll(h.repo, "ignore rules");
    const config = testConfig({ provisioning: { allowlist: [".env"] } });
    const parent = await createRootWorkspace(h.context({ config }));
    await writeFileAt(parent.path, ".env", "DUMMY=allowlisted\n");
    await writeFileAt(parent.path, "unlisted.local", "DUMMY=unlisted\n");

    const child = await createWorkerChild(parent, config);

    expect(await readText(child.path, ".env")).toBe("DUMMY=allowlisted\n");
    expect(existsSync(join(child.path, "unlisted.local"))).toBe(false);
    // The parent keeps its local configuration.
    expect(await readText(parent.path, ".env")).toBe("DUMMY=allowlisted\n");
    expect(await readText(parent.path, "unlisted.local")).toBe("DUMMY=unlisted\n");
  });

  it("copies dependencies privately by default", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules\n");
    await commitAll(h.repo, "ignore rules");
    const config = testConfig({ provisioning: { nodeModules: "private" } });
    const parent = await createRootWorkspace(h.context({ config }));
    await writeFileAt(parent.path, "node_modules/dummy-dep/index.js", "module.exports = 1;\n");

    const child = await createWorkerChild(parent);

    const copied = join(child.path, "node_modules/dummy-dep/index.js");
    expect(await readFile(copied, "utf8")).toBe("module.exports = 1;\n");
    expect((await lstat(join(child.path, "node_modules"))).isSymbolicLink()).toBe(false);
    // Copying never mutates the source dependency tree.
    expect(await readText(parent.path, "node_modules/dummy-dep/index.js")).toBe(
      "module.exports = 1;\n",
    );
    expect((await lstat(join(parent.path, "node_modules"))).isSymbolicLink()).toBe(false);
  });

  it("reuses the parent dependencies through a validated symlink when configured", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules\n");
    await writeFileAt(
      h.repo,
      "package.json",
      JSON.stringify({ name: "fixture", dependencies: { "dummy-dep": "1.0.0" } }),
    );
    await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(h.repo, "dependency manifests");
    const config = testConfig({ provisioning: { nodeModules: "symlink" } });
    const parent = await createRootWorkspace(h.context({ config }));
    await writeFileAt(
      parent.path,
      "node_modules/.pi-workspaces-platform.json",
      JSON.stringify({ signature: platformSignature() }),
    );
    await writeFileAt(parent.path, "node_modules/dummy-dep/index.js", "module.exports = 2;\n");

    const child = await createWorkerChild(parent, config);

    const link = join(child.path, "node_modules");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await realpath(link)).toBe(await realpath(join(parent.path, "node_modules")));
    expect(await readFile(join(link, "dummy-dep/index.js"), "utf8")).toBe("module.exports = 2;\n");
  });

  it("marks the child failed when provisioning fails, leaving the parent untouched", async () => {
    await writeFileAt(h.repo, ".gitignore", ".env\n");
    await commitAll(h.repo, "ignore rules");
    const config = testConfig({ provisioning: { allowlist: [".env", "../escape"] } });
    const parent = await createRootWorkspace(h.context({ config }));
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
