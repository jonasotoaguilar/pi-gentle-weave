import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRegistry, SCHEMA_VERSION } from "../../../src/core/registry/index.ts";
import { must } from "./helpers.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-ws-migrations-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("registry migrations", () => {
  it("applies the versioned schema to a fresh database", () => {
    const registry = openRegistry(join(dir, "registry.db"));
    expect(SCHEMA_VERSION).toBeGreaterThan(0);
    expect(registry.schemaVersion).toBe(SCHEMA_VERSION);
    registry.close();
  });

  it("is idempotent when the same database is opened again", () => {
    const dbPath = join(dir, "registry.db");
    const first = openRegistry(dbPath);
    first.repositories.upsert({ commonDir: join(dir, "repo.git"), primaryPath: join(dir, "repo") });
    const before = first.schemaVersion;
    first.close();

    const second = openRegistry(dbPath);
    expect(second.schemaVersion).toBe(before);
    expect(second.repositories.list()).toHaveLength(1);
    second.close();

    const third = openRegistry(dbPath);
    expect(third.schemaVersion).toBe(SCHEMA_VERSION);
    expect(third.repositories.list()).toHaveLength(1);
    third.close();
  });

  it("creates the parent directory of a nested database path", () => {
    const dbPath = join(dir, "nested", "deeper", "registry.db");
    const registry = openRegistry(dbPath);
    expect(registry.dbPath).toBe(dbPath);
    expect(registry.repositories.list()).toEqual([]);
    registry.close();
  });

  it("keeps committed state readable after a reopen", () => {
    const dbPath = join(dir, "registry.db");
    const first = openRegistry(dbPath);
    const repository = first.repositories.upsert({
      commonDir: join(dir, "repo.git"),
      primaryPath: join(dir, "repo"),
    });
    first.workspaces.createIntent({
      id: "ws-durable",
      repositoryId: repository.id,
      kind: "root",
      provenance: "automatic",
      displayName: "provisional",
      path: join(dir, "provisional"),
    });
    first.close();

    const second = openRegistry(dbPath);
    const workspace = must(second.workspaces.get("ws-durable"));
    expect(workspace.creationState).toBe("intent");
    expect(workspace.repositoryId).toBe(repository.id);
    second.close();
  });
});
