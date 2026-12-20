import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRegistry, SCHEMA_VERSION } from "../../../lib/registry/index.ts";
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

  it("migrates an existing version-1 database with delegations and records the launching session", () => {
    const dbPath = join(dir, "registry.db");
    const first = openRegistry(dbPath);
    const repository = first.repositories.upsert({
      commonDir: join(dir, "repo.git"),
      primaryPath: join(dir, "repo"),
    });
    const workspace = first.workspaces.markCreated(
      first.workspaces.createIntent({
        id: "ws-old",
        repositoryId: repository.id,
        kind: "root",
        provenance: "automatic",
        displayName: "old",
        path: join(dir, "old"),
      }).id,
    );
    first.delegations.create({
      id: "delegation-old",
      role: "worker",
      parentWorkspaceId: workspace.id,
    });
    first.close();

    const raw = new DatabaseSync(dbPath);
    const columns = raw.prepare("PRAGMA table_info(delegations)").all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === "launching_session_id")) {
      raw.exec("ALTER TABLE delegations DROP COLUMN launching_session_id");
    }
    if (columns.some((column) => column.name === "task_label")) {
      raw.exec("ALTER TABLE delegations DROP COLUMN task_label");
    }
    const workspaceColumns = raw.prepare("PRAGMA table_info(workspaces)").all() as Array<{
      name: string;
    }>;
    if (workspaceColumns.some((column) => column.name === "closed")) {
      raw.exec("ALTER TABLE workspaces DROP COLUMN closed");
    }
    raw.exec("DROP TABLE IF EXISTS session_odds");
    raw.exec("DROP TABLE IF EXISTS primary_claims");
    raw.exec("PRAGMA user_version = 1");
    raw.close();

    const migrated = openRegistry(dbPath);
    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
    expect(must(migrated.workspaces.get("ws-old")).closed).toBe(false);
    const existing = must(migrated.delegations.get("delegation-old"));
    expect(existing.launchingSessionId).toBeNull();
    expect(existing.taskLabel).toBeNull();
    const created = migrated.delegations.create({
      id: "delegation-new",
      role: "worker",
      parentWorkspaceId: workspace.id,
      launchingSessionId: "session-9",
      taskLabel: "T2 · odd",
    });
    expect(created.launchingSessionId).toBe("session-9");
    expect(created.taskLabel).toBe("T2 · odd");
    migrated.close();
  });

  it("migrates a version-4 database by adding session_odds and keeping its rows", () => {
    const dbPath = join(dir, "registry.db");
    const first = openRegistry(dbPath);
    const repository = first.repositories.upsert({
      commonDir: join(dir, "repo.git"),
      primaryPath: join(dir, "repo"),
    });
    const workspace = first.workspaces.createIntent({
      id: "ws-v4",
      repositoryId: repository.id,
      kind: "root",
      provenance: "automatic",
      displayName: "v4",
      path: join(dir, "v4"),
    });
    first.sessions.upsert({ id: "s-v4", repositoryId: repository.id });
    first.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP TABLE IF EXISTS session_odds");
    raw.exec("DROP TABLE IF EXISTS primary_claims");
    raw.exec("PRAGMA user_version = 4");
    raw.close();

    const migrated = openRegistry(dbPath);
    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
    expect(migrated.workspaces.get("ws-v4")?.displayName).toBe("v4");
    const touch = migrated.sessionOdds.record({
      sessionId: "s-v4",
      workspaceId: workspace.id,
      oddPath: "odd/tasks/v4.md",
    });
    expect(touch.oddPath).toBe("odd/tasks/v4.md");
    expect(migrated.sessionOdds.listForWorkspace(workspace.id)).toHaveLength(1);
    migrated.close();

    const reopened = openRegistry(dbPath);
    expect(reopened.sessionOdds.listForSession("s-v4")).toHaveLength(1);
    reopened.close();
  });

  it("migrates a version-5 database by adding primary_claims and keeping its rows", () => {
    const dbPath = join(dir, "registry.db");
    const first = openRegistry(dbPath);
    const repository = first.repositories.upsert({
      commonDir: join(dir, "repo.git"),
      primaryPath: join(dir, "repo"),
    });
    first.workspaces.createIntent({
      id: "ws-v5",
      repositoryId: repository.id,
      kind: "root",
      provenance: "automatic",
      displayName: "v5",
      path: join(dir, "v5"),
    });
    first.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP TABLE IF EXISTS primary_claims");
    raw.exec("PRAGMA user_version = 5");
    raw.close();

    const migrated = openRegistry(dbPath);
    expect(migrated.schemaVersion).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(6);
    expect(migrated.workspaces.get("ws-v5")?.displayName).toBe("v5");
    expect(migrated.repositories.list()).toHaveLength(1);
    migrated.close();

    const check = new DatabaseSync(dbPath);
    const columns = check.prepare("PRAGMA table_info(primary_claims)").all() as Array<{
      name: string;
      pk: number;
    }>;
    expect(columns.map((column) => column.name)).toEqual([
      "repository_id",
      "session_id",
      "owner_pid",
      "owner_start_marker",
      "branch",
      "generation",
      "acquired_at",
      "updated_at",
    ]);
    expect(columns.find((column) => column.name === "repository_id")?.pk).toBeGreaterThan(0);
    const fks = check.prepare("PRAGMA foreign_key_list(primary_claims)").all() as Array<{
      table: string;
      on_delete: string;
    }>;
    expect(fks).toHaveLength(1);
    expect(fks[0]?.table).toBe("repositories");
    expect(fks[0]?.on_delete).toBe("CASCADE");
    check.close();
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
