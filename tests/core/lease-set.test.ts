import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateWriteGuard } from "../../lib/guard.ts";
import {
  acquireExtraLease,
  holdsLease,
  homeLease,
  releaseAllLeases,
  renewAllLeases,
} from "../../lib/lease-set.ts";
import type { Registry } from "../../lib/registry/index.ts";
import {
  acquireLease,
  getLease,
  openRegistry,
  processStartMarker,
  releaseLease,
} from "../../lib/registry/index.ts";
import type { RuntimeState } from "../../lib/runtime.ts";
import type { WorkspaceRecord } from "../../lib/types.ts";
import { createStubAdapter, runtimeState, workspaceRecord } from "../pi/fake.ts";

const HOME = "ws-home";
const EXTRA = "ws-extra";

let dir: string;
let dbPath: string;
let registry: Registry;
let home: WorkspaceRecord;

function seedWorkspace(workspaceId: string): void {
  const repository = registry.repositories.upsert({
    commonDir: join(dir, "repo.git"),
    primaryPath: join(dir, "repo"),
  });
  registry.workspaces.createIntent({
    id: workspaceId,
    repositoryId: repository.id,
    kind: "root",
    provenance: "manual",
    displayName: workspaceId,
    path: join(dir, workspaceId),
  });
}

function state(leases = new Map<string, number>()): RuntimeState {
  return runtimeState({
    adapter: createStubAdapter(),
    binding: { kind: "managed", workspace: home },
    registry,
    stateDir: dir,
    sessionId: "session-1",
    leases,
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-ws-lease-set-"));
  dbPath = join(dir, "registry.db");
  registry = openRegistry(dbPath);
  seedWorkspace(HOME);
  seedWorkspace(EXTRA);
  home = workspaceRecord({ id: HOME, path: join(dir, HOME) });
});

afterEach(async () => {
  registry.close();
  await rm(dir, { recursive: true, force: true });
});

describe("lease set", () => {
  it("holds two workspaces at once", () => {
    const s = state();
    expect(acquireExtraLease(s, HOME)).toMatchObject({ ok: true });
    expect(acquireExtraLease(s, EXTRA)).toMatchObject({ ok: true });
    expect(holdsLease(s, HOME)).toBe(true);
    expect(holdsLease(s, EXTRA)).toBe(true);
    expect(homeLease(s)).toEqual({ workspaceId: HOME, generation: 1 });
    expect(getLease(EXTRA, { dbPath })?.ownerSessionId).toBe("session-1");
  });

  it("refuses a live other owner without throwing and records nothing", () => {
    acquireLease(
      EXTRA,
      {
        sessionId: "other-session",
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      },
      { dbPath },
    );
    const s = state();
    const result = acquireExtraLease(s, EXTRA);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("other-session");
    expect(holdsLease(s, EXTRA)).toBe(false);
  });

  it("releasing releases both leases", () => {
    const s = state();
    acquireExtraLease(s, HOME);
    acquireExtraLease(s, EXTRA);
    const result = releaseAllLeases(s);
    expect(result.released).toHaveLength(2);
    expect(s.leases.size).toBe(0);
    expect(getLease(HOME, { dbPath })).toBeNull();
    expect(getLease(EXTRA, { dbPath })).toBeNull();
  });

  it("renewing renews both leases", () => {
    const s = state();
    acquireExtraLease(s, HOME);
    acquireExtraLease(s, EXTRA);
    const before = getLease(EXTRA, { dbPath })?.heartbeatAt ?? 0;
    const result = renewAllLeases(s);
    expect(result.lost).toEqual([]);
    expect(result.renewed.map((l) => l.workspaceId).sort()).toEqual([EXTRA, HOME]);
    expect(getLease(EXTRA, { dbPath })?.heartbeatAt ?? 0).toBeGreaterThanOrEqual(before);
    expect(holdsLease(s, HOME)).toBe(true);
    expect(holdsLease(s, EXTRA)).toBe(true);
  });

  it("a lost extra lease drops only that entry and is reported once", () => {
    const s = state();
    acquireExtraLease(s, HOME);
    const extra = acquireExtraLease(s, EXTRA);
    if (!extra.ok) throw new Error("extra lease should be acquired");
    releaseLease(EXTRA, extra.lease.generation, { dbPath });

    const first = renewAllLeases(s);
    expect(first.lost.map((l) => l.lease.workspaceId)).toEqual([EXTRA]);
    expect(holdsLease(s, EXTRA)).toBe(false);
    expect(holdsLease(s, HOME)).toBe(true);
    expect(homeLease(s)).not.toBeNull();

    const second = renewAllLeases(s);
    expect(second.lost).toEqual([]);
  });

  it("guard blocks when the home lease is missing even if an extra lease is held", () => {
    const s = state(new Map([[EXTRA, 1]]));
    // Registry is not consulted by the guard decision; homeLease is the ask.
    const result = evaluateWriteGuard({
      enabled: true,
      toolName: "write",
      binding: s.binding,
      hasLease: homeLease(s) !== null,
    });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("lease");
  });

  it("guard allows when the home lease is held", () => {
    const s = state(
      new Map([
        [EXTRA, 1],
        [HOME, 1],
      ]),
    );
    expect(
      evaluateWriteGuard({
        enabled: true,
        toolName: "write",
        binding: s.binding,
        hasLease: homeLease(s) !== null,
      }),
    ).toBeNull();
  });
});
