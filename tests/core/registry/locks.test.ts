import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseAll } from "../../../lib/lifecycle/env.ts";
import { openDatabase } from "../../../lib/registry/db.ts";
import {
  acquireParentLock,
  acquireRepoLock,
  LockOwnershipError,
  LockTimeoutError,
  parentLockPath,
  repoLockPath,
} from "../../../lib/registry/index.ts";
import {
  holdingLockFixture,
  must,
  spawnFixture,
  tryingLockFixture,
  writeFixture,
} from "./helpers.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pi-ws-locks-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("repository and parent locks", () => {
  it("excludes a second acquirer in the same process until release", () => {
    const lockDir = join(dir, "state");
    const handle = acquireRepoLock(lockDir, "repo-1", { timeoutMs: 100 });
    expect(handle.token).toBeTruthy();

    expect(() => acquireRepoLock(lockDir, "repo-1", { timeoutMs: 150 })).toThrow(LockTimeoutError);

    handle.release();
    const second = acquireRepoLock(lockDir, "repo-1", { timeoutMs: 150 });
    second.release();
  });

  it("keeps repository and parent locks independent", () => {
    const lockDir = join(dir, "state");
    const repoLock = acquireRepoLock(lockDir, "repo-1", { timeoutMs: 100 });
    const parentLock = acquireParentLock(lockDir, "ws-1", { timeoutMs: 100 });

    expect(repoLockPath(lockDir, "repo-1")).not.toBe(parentLockPath(lockDir, "ws-1"));
    expect(() => acquireRepoLock(lockDir, "repo-2", { timeoutMs: 50 })).not.toThrow();

    repoLock.release();
    parentLock.release();
  });

  it("creates lock directories and files with private permissions", () => {
    if (process.platform === "win32") return;
    const lockDir = join(dir, "secure-state");
    const handle = acquireRepoLock(lockDir, "repo-mode", { timeoutMs: 100 });
    try {
      expect(statSync(join(lockDir, "locks")).mode & 0o777).toBe(0o700);
      expect(statSync(repoLockPath(lockDir, "repo-mode")).mode & 0o777).toBe(0o600);
    } finally {
      handle.release();
    }
  });

  it("creates the registry database privately", () => {
    if (process.platform === "win32") return;
    const dbPath = join(dir, "private-state", "registry.db");
    const db = openDatabase(dbPath);
    try {
      expect(statSync(join(dir, "private-state")).mode & 0o777).toBe(0o700);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    } finally {
      db.close();
    }
  });

  it("writes owner identity into the lock file", async () => {
    const lockDir = join(dir, "state");
    const handle = acquireRepoLock(lockDir, "repo-owner", { timeoutMs: 100 });
    const raw = JSON.parse(await readFile(repoLockPath(lockDir, "repo-owner"), "utf8")) as {
      pid: number;
      startMarker: string | null;
      token: string;
    };

    expect(raw.pid).toBe(process.pid);
    expect(raw.token).toBe(handle.token);
    expect(raw.startMarker).not.toBeNull();
    handle.release();
  });

  it("releaseAll releases every handle and aggregates errors", () => {
    const released: string[] = [];
    const handle = (name: string, fail: boolean) => ({
      path: name,
      token: name,
      info: { pid: 1, startMarker: null, token: name, acquiredAt: 0 },
      release: () => {
        released.push(name);
        if (fail) throw new Error(`boom-${name}`);
      },
      withLock: <T>(fn: () => T): T => fn(),
    });
    let thrown: unknown;
    try {
      releaseAll([handle("a", true), handle("b", false), handle("c", true)]);
    } catch (error) {
      thrown = error;
    }
    expect(released).toEqual(["c", "b", "a"]);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors.map((e) => (e as Error).message)).toEqual([
      "boom-c",
      "boom-a",
    ]);
  });

  it("releaseAll wraps a single failure in an AggregateError", () => {
    const failure = new Error("boom-only");
    const handle = {
      path: "only",
      token: "only",
      info: { pid: 1, startMarker: null, token: "only", acquiredAt: 0 },
      release: () => {
        throw failure;
      },
      withLock: <T>(fn: () => T): T => fn(),
    };
    let thrown: unknown;
    try {
      releaseAll([handle]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([failure]);
  });

  it("runs a callback through withLock and releases afterwards", () => {
    const lockDir = join(dir, "state");
    const handle = acquireRepoLock(lockDir, "repo-with", { timeoutMs: 100 });

    const result = handle.withLock(() => "done");
    expect(result).toBe("done");

    const reused = acquireRepoLock(lockDir, "repo-with", { timeoutMs: 100 });
    reused.release();
  });

  it("refuses to release a replaced lock and leaves that file untouched", async () => {
    const lockDir = join(dir, "state");
    const handle = acquireRepoLock(lockDir, "repo-steal", { timeoutMs: 100 });
    const path = repoLockPath(lockDir, "repo-steal");
    const stolen = JSON.stringify({ pid: process.pid, startMarker: null, token: "other-token" });
    await writeFile(path, stolen, "utf8");

    expect(() => handle.release()).toThrow(LockOwnershipError);
    expect(await readFile(path, "utf8")).toBe(stolen);
  });

  it("excludes a second process holding the lock", async () => {
    const lockDir = join(dir, "state");
    const holder = spawnFixture(writeFixture(dir, "hold.mjs", holdingLockFixture()), [
      lockDir,
      "repo-cross",
    ]);
    try {
      const line = await holder.waitForLine(/^acquired:/);
      expect(line.startsWith("acquired:")).toBe(true);

      const contender = spawnFixture(writeFixture(dir, "try.mjs", tryingLockFixture()), [
        lockDir,
        "repo-cross",
        "300",
      ]);
      const outcome = await contender.waitForLine(/^(acquired|refused):/);
      await contender.waitForExit();
      expect(outcome).toBe("refused:LockTimeoutError");
    } finally {
      holder.kill();
      await holder.waitForExit();
    }
  });

  it("hands the lock to another process after a clean release", async () => {
    const lockDir = join(dir, "state");
    const holder = acquireRepoLock(lockDir, "repo-clean", { timeoutMs: 100 });
    const contender = spawnFixture(writeFixture(dir, "try.mjs", tryingLockFixture()), [
      lockDir,
      "repo-clean",
      "300",
    ]);
    expect(await contender.waitForLine(/^(acquired|refused):/)).toBe("refused:LockTimeoutError");
    await contender.waitForExit();

    holder.release();
    const after = spawnFixture(writeFixture(dir, "try.mjs", tryingLockFixture()), [
      lockDir,
      "repo-clean",
      "2000",
    ]);
    const acquired = await after.waitForLine(/^(acquired|refused):/);
    expect(acquired.startsWith("acquired:")).toBe(true);
    expect(must(acquired.split(":")[1]).length).toBeGreaterThan(0);
    await after.waitForExit();
  });

  it("reclaims a lock only after its owner process died", async () => {
    const lockDir = join(dir, "state");
    const holder = spawnFixture(writeFixture(dir, "hold.mjs", holdingLockFixture()), [
      lockDir,
      "repo-stale",
    ]);
    await holder.waitForLine(/^acquired:/);
    const pid = holder.pid;
    holder.kill("SIGKILL");
    await holder.waitForExit();

    const reclaimed = acquireRepoLock(lockDir, "repo-stale", { timeoutMs: 2_000 });
    expect(reclaimed.token).toBeTruthy();
    reclaimed.release();
    expect(pid).toBeGreaterThan(0);
  });

  it("never reclaims a live owner regardless of the recorded age", async () => {
    const lockDir = join(dir, "state");
    const holder = spawnFixture(writeFixture(dir, "hold.mjs", holdingLockFixture()), [
      lockDir,
      "repo-live",
    ]);
    try {
      await holder.waitForLine(/^acquired:/);
      const path = repoLockPath(lockDir, "repo-live");
      const raw = JSON.parse(await readFile(path, "utf8")) as {
        pid: number;
        startMarker: string | null;
        token: string;
        acquiredAt: number;
      };
      // An ancient timestamp must not make a live lock reclaimable.
      raw.acquiredAt = 1;
      await writeFile(path, JSON.stringify(raw), "utf8");

      // The wait is far longer than any poll or reclaim threshold: liveness alone decides.
      expect(() => acquireRepoLock(lockDir, "repo-live", { timeoutMs: 1_500 })).toThrow(
        LockTimeoutError,
      );
      expect(JSON.parse(await readFile(path, "utf8")).token).toBe(raw.token);
    } finally {
      holder.kill();
      await holder.waitForExit();
    }
  });

  it("does not reclaim a lock whose owner cannot be verified", async () => {
    const lockDir = join(dir, "state");
    const corruptPath = repoLockPath(lockDir, "repo-corrupt");
    const reusedPath = repoLockPath(lockDir, "repo-reused");
    await mkdir(dirname(corruptPath), { recursive: true });
    await writeFile(corruptPath, "", "utf8");
    await writeFile(
      reusedPath,
      JSON.stringify({ pid: process.pid, startMarker: "0", token: "reused" }),
      "utf8",
    );

    // A start marker mismatch means the pid was reused: the owner is gone.
    const reclaimed = acquireRepoLock(lockDir, "repo-reused", { timeoutMs: 500 });
    reclaimed.release();

    // An unreadable lock cannot be proven dead, so it stays held.
    expect(() => acquireRepoLock(lockDir, "repo-corrupt", { timeoutMs: 200 })).toThrow(
      LockTimeoutError,
    );
  });

  it("keeps a structurally corrupt lock with a live pid fail-closed", async () => {
    const lockDir = join(dir, "state");
    const path = repoLockPath(lockDir, "repo-bad-marker");
    await mkdir(dirname(path), { recursive: true });
    // Parses as JSON with a live pid, but the start marker cannot identify the owner.
    const corrupt = JSON.stringify({
      pid: process.pid,
      startMarker: 0,
      token: "corrupt",
      acquiredAt: 1,
    });
    await writeFile(path, corrupt, "utf8");

    expect(() => acquireRepoLock(lockDir, "repo-bad-marker", { timeoutMs: 200 })).toThrow(
      LockTimeoutError,
    );
    expect(await readFile(path, "utf8")).toBe(corrupt);
  });
});
