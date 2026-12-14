import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openRegistry, type Registry } from "../../../lib/registry/index.ts";
import { loadManagerData } from "../../../lib/tui/loader.ts";

let stateDir: string;
let registry: Registry;
let currentRepo: string;
let otherRepo: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "panel-live-"));
  registry = openRegistry(join(stateDir, "registry.db"));
  currentRepo = registry.repositories.upsert({
    commonDir: join(stateDir, "a/.git"),
    primaryPath: join(stateDir, "a"),
  }).id;
  otherRepo = registry.repositories.upsert({
    commonDir: join(stateDir, "b/.git"),
    primaryPath: join(stateDir, "b"),
  }).id;
});

afterEach(async () => {
  registry.close();
  await rm(stateDir, { recursive: true, force: true });
});

describe("live markers in the panel loader", () => {
  it("marks only the current project's checkout as current, not every project's", async () => {
    const data = await loadManagerData({
      registry,
      repositoryId: currentRepo,
      sessionId: "s-1",
      currentWorkspaceId: null,
      allProjects: true,
      now: () => Date.now(),
      probeGit: false,
    });

    const current = data.workspaces.find((row) => row.repositoryId === currentRepo);
    const other = data.workspaces.find((row) => row.repositoryId === otherRepo);
    expect(current?.isPrimaryCheckout).toBe(true);
    expect(current?.isCurrent).toBe(true);
    expect(other?.isPrimaryCheckout).toBe(true);
    expect(other?.isCurrent).toBe(false);
  });
});
