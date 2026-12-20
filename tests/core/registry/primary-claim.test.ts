import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquirePrimaryClaim,
  getPrimaryClaim,
  openRegistry,
  processStartMarker,
  releasePrimaryClaim,
} from "../../../lib/registry/index.ts";
import type { Clock } from "../../../lib/types.ts";
import { must } from "./helpers.ts";

class TestClock implements Clock {
  private current = 50_000;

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
let repositoryId: string;

function owner(sessionId: string) {
  return { sessionId, pid: process.pid, startMarker: processStartMarker(process.pid) };
}

/** A pid whose process has already exited, so the recorded owner is verified dead. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  return must(child.pid);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-ws-primary-claim-"));
  dbPath = join(dir, "registry.db");
  clock = new TestClock();
  const registry = openRegistry(dbPath, { clock });
  repositoryId = registry.repositories.upsert({
    commonDir: join(dir, "repo.git"),
    primaryPath: join(dir, "repo"),
  }).id;
  registry.close();
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("primary claims", () => {
  it("grants the first claim with generation 1 and reads it back", () => {
    expect(getPrimaryClaim(repositoryId, { dbPath })).toBeNull();

    const { claim, acquired } = acquirePrimaryClaim(
      { repositoryId, owner: owner("s-1"), branch: "feature/a" },
      { dbPath, clock },
    );

    expect(acquired).toBe(true);
    expect(claim.repositoryId).toBe(repositoryId);
    expect(claim.sessionId).toBe("s-1");
    expect(claim.ownerPid).toBe(process.pid);
    expect(claim.ownerStartMarker).not.toBeNull();
    expect(claim.branch).toBe("feature/a");
    expect(claim.generation).toBe(1);
    expect(claim.acquiredAt).toBe(clock.now());
    expect(claim.updatedAt).toBe(clock.now());

    const stored = must(getPrimaryClaim(repositoryId, { dbPath }));
    expect(stored).toEqual(claim);
  });

  it("keeps generation and updates branch and updated_at for the same owner", () => {
    acquirePrimaryClaim(
      { repositoryId, owner: owner("s-1"), branch: "feature/a" },
      { dbPath, clock },
    );
    clock.advance(300);

    const { claim, acquired } = acquirePrimaryClaim(
      { repositoryId, owner: owner("s-1"), branch: "feature/b" },
      { dbPath, clock },
    );

    expect(acquired).toBe(true);
    expect(claim.generation).toBe(1);
    expect(claim.branch).toBe("feature/b");
    expect(claim.acquiredAt).toBe(50_000);
    expect(claim.updatedAt).toBe(clock.now());

    // Omitting branch keeps the stored branch but still refreshes updated_at.
    clock.advance(300);
    const again = acquirePrimaryClaim(
      { repositoryId, owner: owner("s-1") },
      { dbPath, clock },
    );
    expect(again.acquired).toBe(true);
    expect(again.claim.generation).toBe(1);
    expect(again.claim.branch).toBe("feature/b");
    expect(again.claim.updatedAt).toBe(clock.now());
  });

  it("refuses a live other owner and leaves the claim unchanged", () => {
    const first = acquirePrimaryClaim(
      { repositoryId, owner: owner("s-1"), branch: "feature/a" },
      { dbPath, clock },
    ).claim;
    clock.advance(300);

    const refused = acquirePrimaryClaim(
      { repositoryId, owner: owner("s-2"), branch: "feature/b" },
      { dbPath, clock },
    );

    expect(refused.acquired).toBe(false);
    expect(refused.claim).toEqual(first);
    expect(must(getPrimaryClaim(repositoryId, { dbPath }))).toEqual(first);
  });

  it("replaces a dead owner with generation incremented by one", () => {
    acquirePrimaryClaim(
      {
        repositoryId,
        owner: { sessionId: "s-dead", pid: deadPid(), startMarker: "gone" },
        branch: "feature/dead",
      },
      { dbPath, clock },
    );
    clock.advance(100);

    const takeover = acquirePrimaryClaim(
      { repositoryId, owner: owner("s-live"), branch: "feature/live" },
      { dbPath, clock },
    );

    expect(takeover.acquired).toBe(true);
    expect(takeover.claim.sessionId).toBe("s-live");
    expect(takeover.claim.branch).toBe("feature/live");
    expect(takeover.claim.generation).toBe(2);
    expect(takeover.claim.acquiredAt).toBe(clock.now());
    expect(takeover.claim.updatedAt).toBe(clock.now());
    expect(must(getPrimaryClaim(repositoryId, { dbPath }))).toEqual(takeover.claim);
  });

  it("releases only for the owning session and returns the removed record", () => {
    const { claim } = acquirePrimaryClaim(
      { repositoryId, owner: owner("s-1"), branch: "feature/a" },
      { dbPath, clock },
    );

    expect(releasePrimaryClaim({ repositoryId, sessionId: "s-other" }, { dbPath })).toBeNull();
    expect(must(getPrimaryClaim(repositoryId, { dbPath }))).toEqual(claim);

    const removed = releasePrimaryClaim({ repositoryId, sessionId: "s-1" }, { dbPath });
    expect(removed).toEqual(claim);
    expect(getPrimaryClaim(repositoryId, { dbPath })).toBeNull();
    expect(releasePrimaryClaim({ repositoryId, sessionId: "s-1" }, { dbPath })).toBeNull();
  });
});
