import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDebugLog,
  DEBUG_EVENTS,
  DEBUG_LOG_FILE,
  DEBUG_LOG_MAX_BYTES,
  DEBUG_LOG_ROTATED_FILE,
  type DebugFields,
} from "../../../src/core/observability/index.ts";

const clock = { now: () => Date.UTC(2024, 4, 6, 7, 8, 9, 10) };

let stateDir: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "pi-ws-debug-"));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

async function lines(file: string): Promise<string[]> {
  const text = await readFile(join(stateDir, file), "utf8");
  return text.trimEnd().split("\n");
}

describe("createDebugLog", () => {
  it("uses the documented event names", () => {
    expect(DEBUG_EVENTS).toEqual(["create", "relocate", "pending-move", "remove", "restore"]);
  });

  it("writes nothing while it is disabled", () => {
    const log = createDebugLog({ stateDir, enabled: false, clock });

    log.log("create", { workspace: "ws-1", path: "/tmp/ws-1" });

    expect(log.enabled).toBe(false);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("writes one line with the timestamp, the event and the documented fields", async () => {
    const log = createDebugLog({ stateDir, enabled: true, clock });

    log.log("relocate", {
      workspace: "ws-1",
      repository: "repo-1",
      kind: "root",
      fromPath: "/tmp/old",
      toPath: "/tmp/new",
      branch: "workspace/a82f",
      outcome: "moved",
      durationMs: 5,
    });

    expect(await lines(DEBUG_LOG_FILE)).toEqual([
      "2024-05-06T07:08:09.010Z relocate workspace=ws-1 repository=repo-1 kind=root fromPath=/tmp/old toPath=/tmp/new branch=workspace/a82f outcome=moved durationMs=5",
    ]);
  });

  it("never records file contents, credentials, diffs or hook payloads", async () => {
    const log = createDebugLog({ stateDir, enabled: true, clock });

    log.log("create", {
      workspace: "ws-1",
      content: "SECRET FILE BODY",
      diff: "@@ -1 +1 @@",
      token: "ghp_secret_token",
      payload: '{"hook":"after_workspace_create"}',
      command: "npm run release",
      password: "hunter2",
    } as DebugFields);

    const text = await readFile(join(stateDir, DEBUG_LOG_FILE), "utf8");

    expect(text).toBe("2024-05-06T07:08:09.010Z create workspace=ws-1\n");
  });

  it("bounds a single event even when a value is oversized", async () => {
    const log = createDebugLog({ stateDir, enabled: true, clock });

    log.log("remove", { workspace: "ws-1", reason: "y".repeat(DEBUG_LOG_MAX_BYTES * 2) });

    expect(statSync(join(stateDir, DEBUG_LOG_FILE)).size).toBeLessThanOrEqual(DEBUG_LOG_MAX_BYTES);
    expect(await lines(DEBUG_LOG_FILE)).toHaveLength(1);
  });

  it("keeps the file bounded by rotating it", async () => {
    const log = createDebugLog({ stateDir, enabled: true, clock });

    for (let index = 0; index < 4000; index += 1) {
      log.log("create", { workspace: `ws-${index}`, reason: "x".repeat(180) });
    }

    const current = join(stateDir, DEBUG_LOG_FILE);
    const rotated = join(stateDir, DEBUG_LOG_ROTATED_FILE);

    expect(existsSync(current)).toBe(true);
    expect(existsSync(rotated)).toBe(true);
    expect(statSync(current).size).toBeLessThanOrEqual(DEBUG_LOG_MAX_BYTES);
    expect(statSync(rotated).size).toBeLessThanOrEqual(DEBUG_LOG_MAX_BYTES);

    const kept = [...(await lines(DEBUG_LOG_FILE)), ...(await lines(DEBUG_LOG_ROTATED_FILE))];
    expect(kept.length).toBeLessThan(4000);
    for (const line of kept) {
      expect(line).toMatch(
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z (create|relocate|pending-move|remove|restore)( \w+=\S*)*$/,
      );
    }
  });
});
