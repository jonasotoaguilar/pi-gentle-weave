import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireLease,
  assertFence,
  getLease,
  heartbeatLease,
  LeaseHeldError,
  openRegistry,
  processStartMarker,
  releaseLease,
  StaleFenceError,
  takeLease,
  transferLease,
} from "../../../lib/registry/index.ts";
import type { Clock } from "../../../lib/types.ts";
import {
  holdingLeaseFixture,
  must,
  spawnFixture,
  tryingLeaseFixture,
  writeFixture,
} from "./helpers.ts";

class TestClock implements Clock {
  private current = 5_000;

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

let dir: string;
let dbPath: string;
let clock: TestClock;

function seedWorkspace(workspaceId: string): void {
  const registry = openRegistry(dbPath, { clock });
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
  registry.close();
}

function owner(sessionId: string) {
  return { sessionId, pid: process.pid, startMarker: processStartMarker(process.pid) };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-ws-leases-"));
  dbPath = join(dir, "registry.db");
  clock = new TestClock();
  seedWorkspace("ws-lease");
  seedWorkspace("ws-other");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("writer leases", () => {
  it("grants the first lease with generation 1", () => {
    const lease = acquireLease("ws-lease", owner("s-1"), { dbPath, clock });
    expect(lease.workspaceId).toBe("ws-lease");
    expect(lease.ownerSessionId).toBe("s-1");
    expect(lease.ownerPid).toBe(process.pid);
    expect(lease.ownerStartMarker).not.toBeNull();
    expect(lease.generation).toBe(1);
    expect(lease.acquiredAt).toBe(clock.now());
    expect(lease.heartbeatAt).toBe(clock.now());
    expect(must(getLease("ws-lease", { dbPath })).generation).toBe(1);
  });

  it("refuses a second live owner but allows re-entry by the same owner", () => {
    acquireLease("ws-lease", owner("s-1"), { dbPath, clock });

    expect(() => acquireLease("ws-lease", owner("s-2"), { dbPath, clock })).toThrow(LeaseHeldError);

    const reentrant = acquireLease("ws-lease", owner("s-1"), { dbPath, clock });
    expect(reentrant.generation).toBe(1);
  });

  it("increments the generation after a release", () => {
    acquireLease("ws-lease", owner("s-1"), { dbPath, clock });
    releaseLease("ws-lease", 1, { dbPath, clock });
    expect(getLease("ws-lease", { dbPath })).toBeNull();

    const next = acquireLease("ws-lease", owner("s-2"), { dbPath, clock });
    expect(next.generation).toBe(2);
  });

  it("keeps leases per workspace", () => {
    acquireLease("ws-lease", owner("s-1"), { dbPath, clock });
    const other = acquireLease("ws-other", owner("s-2"), { dbPath, clock });
    expect(other.generation).toBe(1);
    expect(must(getLease("ws-lease", { dbPath })).ownerSessionId).toBe("s-1");
  });

  it("heartbeats only the current generation", () => {
    acquireLease("ws-lease", owner("s-1"), { dbPath, clock });
    clock.advance(300);

    const beaten = heartbeatLease("ws-lease", 1, { dbPath, clock });
    expect(beaten.heartbeatAt).toBe(clock.now());
    expect(beaten.acquiredAt).toBe(clock.now() - 300);

    expect(() => heartbeatLease("ws-lease", 2, { dbPath, clock })).toThrow(StaleFenceError);
  });

  it("rejects a stale generation on release and keeps the lease", () => {
    acquireLease("ws-lease", owner("s-1"), { dbPath, clock });
    expect(() => releaseLease("ws-lease", 99, { dbPath, clock })).toThrow(StaleFenceError);
    expect(must(getLease("ws-lease", { dbPath })).generation).toBe(1);
  });

  it("fetches a lease only while it exists", () => {
    expect(getLease("ws-lease", { dbPath })).toBeNull();
    expect(getLease("ws-missing", { dbPath })).toBeNull();
    acquireLease("ws-lease", owner("s-1"), { dbPath, clock });
    releaseLease("ws-lease", 1, { dbPath, clock });
    expect(getLease("ws-lease", { dbPath })).toBeNull();
  });

  it("refuses to revoke a lease owned by a live process in another process", async () => {
    const holder = spawnFixture(writeFixture(dir, "lease-hold.mjs", holdingLeaseFixture()), [
      dbPath,
      "ws-lease",
      "s-child",
    ]);
    try {
      expect(await holder.waitForLine(/^acquired:/)).toBe("acquired:1");
      expect(() => acquireLease("ws-lease", owner("s-parent"), { dbPath, clock })).toThrow(
        LeaseHeldError,
      );
    } finally {
      holder.kill();
      await holder.waitForExit();
    }
  });

  it("serialises competing processes: exactly one acquires", async () => {
    const script = writeFixture(dir, "lease-try.mjs", tryingLeaseFixture());
    const first = spawnFixture(script, [dbPath, "ws-lease", "s-first"]);
    expect(await first.waitForLine(/^(acquired|refused):/)).toBe("acquired:1");
    await first.waitForExit();

    const second = spawnFixture(script, [dbPath, "ws-lease", "s-second"]);
    expect(await second.waitForLine(/^(acquired|refused):/)).toBe("acquired:2");
    await second.waitForExit();
    // The short-lived holder already exited, so the next process takes over with a new generation.
    expect(must(getLease("ws-lease", { dbPath })).generation).toBe(2);
  });

  it("takes over only after the previous owner is verified dead", async () => {
    const holder = spawnFixture(writeFixture(dir, "lease-hold.mjs", holdingLeaseFixture()), [
      dbPath,
      "ws-lease",
      "s-dead",
    ]);
    expect(await holder.waitForLine(/^acquired:/)).toBe("acquired:1");

    const contender = spawnFixture(writeFixture(dir, "lease-try.mjs", tryingLeaseFixture()), [
      dbPath,
      "ws-lease",
      "s-contender",
    ]);
    expect(await contender.waitForLine(/^(acquired|refused):/)).toBe("refused:LeaseHeldError");
    await contender.waitForExit();

    holder.kill("SIGKILL");
    await holder.waitForExit();

    const takeover = acquireLease("ws-lease", owner("s-contender"), { dbPath, clock });
    expect(takeover.generation).toBe(2);
    expect(takeover.ownerSessionId).toBe("s-contender");
  });

  it("fences a stale generation after a takeover", () => {
    acquireLease("ws-lease", owner("s-1"), { dbPath, clock });
    releaseLease("ws-lease", 1, { dbPath, clock });
    acquireLease("ws-lease", owner("s-2"), { dbPath, clock });

    expect(() => assertFence("ws-lease", 1, { dbPath })).toThrow(StaleFenceError);
    expect(() => assertFence("ws-lease", 2, { dbPath })).not.toThrow();
    expect(() => assertFence("ws-missing", 1, { dbPath })).toThrow(StaleFenceError);
  });

  it("stops fencing once the workspace lease is released", () => {
    acquireLease("ws-lease", owner("s-1"), { dbPath, clock });
    expect(() => assertFence("ws-lease", 1, { dbPath })).not.toThrow();
    releaseLease("ws-lease", 1, { dbPath, clock });
    expect(() => assertFence("ws-lease", 1, { dbPath })).toThrow(StaleFenceError);
  });

  describe("takeLease", () => {
    it("fences a live owner and gives the lease to the taker", () => {
      const workspaceId = "ws-take-live";
      seedWorkspace(workspaceId);
      const holder = acquireLease(
        workspaceId,
        {
          sessionId: "held-session",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath },
      );

      const taken = takeLease(
        workspaceId,
        {
          sessionId: "taker-session",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        "held-session",
        { dbPath },
      );

      expect(taken.ownerSessionId).toBe("taker-session");
      expect(taken.generation).toBeGreaterThan(holder.generation);
      // The displaced session can no longer renew or write.
      expect(() => heartbeatLease(workspaceId, holder.generation, { dbPath })).toThrow(
        StaleFenceError,
      );
      expect(() => assertFence(workspaceId, holder.generation, { dbPath })).toThrow(
        StaleFenceError,
      );
      expect(heartbeatLease(workspaceId, taken.generation, { dbPath }).generation).toBe(
        taken.generation,
      );
    });

    it("refuses when the recorded owner is not the one the caller means to displace", () => {
      const workspaceId = "ws-take-mismatch";
      seedWorkspace(workspaceId);
      const holder = acquireLease(
        workspaceId,
        {
          sessionId: "held-session",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath },
      );

      expect(() =>
        takeLease(
          workspaceId,
          {
            sessionId: "taker-session",
            pid: process.pid,
            startMarker: processStartMarker(process.pid),
          },
          "another-session",
          { dbPath },
        ),
      ).toThrow(StaleFenceError);
      expect(getLease(workspaceId, { dbPath })?.generation).toBe(holder.generation);
    });

    it("refuses to take over a lease nobody holds", () => {
      seedWorkspace("ws-take-free");
      expect(() =>
        takeLease(
          "ws-take-free",
          { sessionId: "taker-session", pid: process.pid, startMarker: null },
          "held-session",
          { dbPath },
        ),
      ).toThrow(StaleFenceError);
    });
  });

  describe("transferLease", () => {
    it("hands the lease to the successor without leaving the workspace unowned", () => {
      const workspaceId = "ws-transfer";
      seedWorkspace(workspaceId);
      const holder = acquireLease(
        workspaceId,
        {
          sessionId: "leaving-session",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath },
      );

      const successor = transferLease(
        workspaceId,
        "leaving-session",
        {
          sessionId: "arriving-session",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath },
      );

      expect(successor.ownerSessionId).toBe("arriving-session");
      expect(successor.generation).toBeGreaterThan(holder.generation);
      // One row throughout: nothing observed the workspace without an owner.
      expect(getLease(workspaceId, { dbPath })?.ownerSessionId).toBe("arriving-session");
      // The leaving session cannot renew or release what it handed over.
      expect(() => heartbeatLease(workspaceId, holder.generation, { dbPath })).toThrow(
        StaleFenceError,
      );
      expect(() => releaseLease(workspaceId, holder.generation, { dbPath })).toThrow(
        StaleFenceError,
      );
    });

    it("refuses a transfer the current owner did not start, and keeps the lease", () => {
      const workspaceId = "ws-transfer-mismatch";
      seedWorkspace(workspaceId);
      const holder = acquireLease(
        workspaceId,
        {
          sessionId: "holder-session",
          pid: process.pid,
          startMarker: processStartMarker(process.pid),
        },
        { dbPath },
      );

      expect(() =>
        transferLease(
          workspaceId,
          "someone-else",
          { sessionId: "arriving-session", pid: process.pid, startMarker: null },
          { dbPath },
        ),
      ).toThrow(StaleFenceError);
      expect(getLease(workspaceId, { dbPath })?.generation).toBe(holder.generation);
      expect(getLease(workspaceId, { dbPath })?.ownerSessionId).toBe("holder-session");
    });

    it("refuses to hand over a lease nobody holds", () => {
      seedWorkspace("ws-transfer-free");
      expect(() =>
        transferLease(
          "ws-transfer-free",
          "holder-session",
          { sessionId: "arriving-session", pid: process.pid, startMarker: null },
          { dbPath },
        ),
      ).toThrow(StaleFenceError);
    });
  });
});
