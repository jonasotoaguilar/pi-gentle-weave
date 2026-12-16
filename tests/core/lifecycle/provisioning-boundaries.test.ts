import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRootWorkspace } from "../../../lib/lifecycle/index.ts";
import { PLATFORM_MARKER_FILE } from "../../../lib/provision/index.ts";
import { commitAll, writeFileAt } from "../git/helpers.ts";
import { type LifecycleFixture, setupLifecycle } from "./helpers.ts";

let h: LifecycleFixture;

beforeEach(async () => {
  h = await setupLifecycle();
});

afterEach(async () => {
  await h.cleanup();
});

describe("provisioning boundaries", () => {
  it("S26/S28: creates a root when reuse fails on an empty dependency tree", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules\n");
    await writeFileAt(h.repo, "package.json", JSON.stringify({ name: "fixture" }));
    await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(h.repo, "dependency manifests");
    await mkdir(join(h.repo, "node_modules"));
    // Dirty the primary lockfile so the new worktree (materialized from HEAD) mismatches it.
    await writeFileAt(
      h.repo,
      "package-lock.json",
      JSON.stringify({ lockfileVersion: 3, changed: true }),
    );

    const record = await createRootWorkspace(h.context());

    expect(record.creationState).toBe("created");
    expect(existsSync(record.path)).toBe(true);
    expect(existsSync(join(record.path, "node_modules"))).toBe(false);
    expect(existsSync(join(h.repo, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);
  });

  it("S27: provisioning an in-checkout env symlink leaves primary bytes private", async () => {
    await writeFileAt(h.repo, ".gitignore", ".env\n.env.*\n");
    await commitAll(h.repo, "ignore local env");
    await writeFileAt(h.repo, ".env.local", "PRIMARY=secret\n");
    await chmod(join(h.repo, ".env.local"), 0o600);
    await symlink(join(h.repo, ".env.local"), join(h.repo, ".env"));

    const record = await createRootWorkspace(h.context());

    const provisioned = join(record.path, ".env");
    expect((await lstat(provisioned)).isSymbolicLink()).toBe(false);
    expect(await readFile(provisioned, "utf8")).toBe("PRIMARY=secret\n");
    expect((await stat(provisioned)).mode & 0o777).toBe(0o600);

    await writeFile(provisioned, "WORKSPACE=changed\n");
    expect(await readFile(join(h.repo, ".env.local"), "utf8")).toBe("PRIMARY=secret\n");
    expect((await lstat(join(h.repo, ".env"))).isSymbolicLink()).toBe(true);
  });

  it("S28: a reused relative local dependency remains readable", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules\nlocal-deps\n");
    await writeFileAt(
      h.repo,
      "package.json",
      JSON.stringify({ name: "fixture", dependencies: { local: "file:./local-deps/pkg" } }),
    );
    await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(h.repo, "dependency manifests");
    await writeFileAt(h.repo, "local-deps/pkg/index.js", "module.exports = 'local';\n");
    await mkdir(join(h.repo, "node_modules"), { recursive: true });
    await symlink("../local-deps/pkg", join(h.repo, "node_modules/local"));
    await symlink("../local-deps/missing", join(h.repo, "node_modules/broken"));

    const record = await createRootWorkspace(h.context());

    const entry = join(record.path, "node_modules/local");
    expect((await lstat(entry)).isSymbolicLink()).toBe(true);
    expect(await realpath(entry)).toBe(await realpath(join(h.repo, "local-deps/pkg")));
    expect(await readFile(join(entry, "index.js"), "utf8")).toBe("module.exports = 'local';\n");
    await expect(lstat(join(record.path, "node_modules/broken"))).rejects.toThrow();
    expect(await readlink(join(h.repo, "node_modules/local"))).toBe("../local-deps/pkg");
    expect(existsSync(join(h.repo, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);
  });

  it("keeps a reused relative dependency readable through an ignored checkout alias", async () => {
    await writeFileAt(h.repo, ".gitignore", "node_modules\nlocal-deps\n");
    await writeFileAt(
      h.repo,
      "package.json",
      JSON.stringify({ name: "fixture", dependencies: { local: "file:./local-deps/pkg" } }),
    );
    await writeFileAt(h.repo, "package-lock.json", JSON.stringify({ lockfileVersion: 3 }));
    await commitAll(h.repo, "dependency manifests");
    await writeFileAt(h.repo, "node_modules/.cache/pkg/index.js", "alias bytes\n");
    await symlink("node_modules/.cache", join(h.repo, "local-deps"));
    await symlink("../local-deps/pkg", join(h.repo, "node_modules/local"));
    await mkdir(join(h.repo, "node_modules/@scope"));
    await symlink("../local", join(h.repo, "node_modules/@scope/local"));

    const record = await createRootWorkspace(h.context());

    const modules = join(record.path, "node_modules");
    expect((await lstat(modules)).isSymbolicLink()).toBe(false);
    expect((await lstat(modules)).isDirectory()).toBe(true);
    const entry = join(modules, "local");
    expect((await lstat(entry)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(modules, "local", "index.js"), "utf8")).toBe("alias bytes\n");
    expect(await readlink(join(h.repo, "node_modules/local"))).toBe("../local-deps/pkg");
    const scoped = join(modules, "@scope/local");
    expect(await readlink(scoped)).toBe("../local");
    expect(await readFile(join(scoped, "index.js"), "utf8")).toBe("alias bytes\n");
    expect(existsSync(join(h.repo, "node_modules", PLATFORM_MARKER_FILE))).toBe(false);
  });
});
