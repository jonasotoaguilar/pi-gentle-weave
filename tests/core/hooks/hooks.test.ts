import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HookContext } from "../../../lib/hooks/index.ts";
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  HOOK_NAMES,
  HookAbortError,
  HookFailureError,
  HookTrustError,
  OUTPUT_TRUNCATION_MARKER,
  runHooks,
  workspaceHooksFor,
} from "../../../lib/hooks/index.ts";

const HOOK_SCRIPT = `
const fs = require("node:fs");
const args = new Map();
for (const value of process.argv.slice(2)) {
  const [rawKey, raw] = value.split("=");
  args.set((rawKey ?? "").replace(/^--/, ""), raw);
}
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  fs.appendFileSync("hook-log.jsonl", JSON.stringify({
    hook: process.env.PI_WORKSPACE_HOOK_NAME,
    role: process.env.PI_WORKSPACE_ROLE,
    repositoryId: process.env.PI_WORKSPACE_REPOSITORY_ID,
    workspaceId: process.env.PI_WORKSPACE_ID,
    snapshotId: process.env.PI_WORKSPACE_SNAPSHOT_ID,
    path: process.env.PI_WORKSPACE_PATH,
    secret: process.env.PI_SECRET_TEST ?? null,
    userprofile: process.env.USERPROFILE ?? null,
    windir: process.env.WINDIR ?? null,
    systemRoot: process.env.SystemRoot ?? null,
    stdin: JSON.parse(input),
  }) + "\\n");
  if (args.has("print")) process.stdout.write("x".repeat(Number(args.get("print"))));
  if (args.has("stderr")) process.stderr.write("e".repeat(Number(args.get("stderr"))));
  const exitCode = Number(args.get("exit") ?? 0);
  const sleep = Number(args.get("sleep") ?? 0);
  if (sleep > 0) setTimeout(() => process.exit(exitCode), sleep);
  else process.exit(exitCode);
});
`;

const roots: string[] = [];
const runningAborts: AbortController[] = [];

async function tempDir(prefix = "pi-ws-hooks-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const controller of runningAborts.splice(0)) controller.abort();
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface HookFixture {
  workspace: string;
  command: (...args: string[]) => string;
}

async function hookFixture(): Promise<HookFixture> {
  const root = await tempDir();
  const script = join(root, "hook.js");
  await writeFile(script, HOOK_SCRIPT);
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  return {
    workspace,
    command: (...args: string[]) => `node ${JSON.stringify(script)} ${args.join(" ")}`,
  };
}

function hookContext(workspace: string): HookContext {
  return {
    role: "worker",
    repositoryId: "repo-1",
    workspaceId: "ws-1",
    sessionId: "session-1",
    snapshotId: "snap-1",
    parentPath: "/parent",
    workspacePath: workspace,
    status: "provisioned",
    trusted: true,
  };
}

async function readLog(workspace: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(workspace, "hook-log.jsonl"), "utf8");
  return raw
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("hook definitions", () => {
  it("exposes the twelve configured hook names", () => {
    expect(HOOK_NAMES).toHaveLength(12);
    expect(HOOK_NAMES).toContain("before_workspace_create");
    expect(HOOK_NAMES).toContain("on_workspace_resume");
    expect(DEFAULT_HOOK_TIMEOUT_MS).toBe(30_000);
  });

  it("runs no hooks for the explore role", () => {
    expect(workspaceHooksFor("explore")).toEqual([]);
    expect(workspaceHooksFor("worker")).toEqual([
      "before_workspace_create",
      "after_workspace_create",
    ]);
    expect(workspaceHooksFor("verify")).toContain("before_workspace_create");
  });
});

describe("runHooks", () => {
  it("runs hooks in definition order and passes context on stdin and in the environment", async () => {
    const fixture = await hookFixture();
    const executions = await runHooks(
      "before_workspace_create",
      hookContext(fixture.workspace),
      ["one", "two", "three"].map((label) => ({ command: fixture.command(`${label}-run`) })),
    );

    expect(executions.map((execution) => execution.exitCode)).toEqual([0, 0, 0]);
    const log = await readLog(fixture.workspace);
    expect(log).toHaveLength(3);
    expect(log[0]?.hook).toBe("before_workspace_create");
    expect(log[0]?.role).toBe("worker");
    expect(log[0]?.repositoryId).toBe("repo-1");
    expect(log[0]?.workspaceId).toBe("ws-1");
    expect(log[0]?.snapshotId).toBe("snap-1");
    expect(log[0]?.path).toBe(fixture.workspace);
    const stdin = log[0]?.stdin as { hook: string; context: Record<string, unknown> };
    expect(stdin.hook).toBe("before_workspace_create");
    expect(stdin.context.role).toBe("worker");
    expect(stdin.context.workspacePath).toBe(fixture.workspace);
  });

  it("omits unrelated process secrets from the hook environment", async () => {
    const fixture = await hookFixture();
    process.env.PI_SECRET_TEST = "hook-secret-value";
    process.env.USERPROFILE = "hook-userprofile-value";
    process.env.WINDIR = "hook-windir-value";
    process.env.SystemRoot = "hook-systemroot-value";
    try {
      await runHooks("before_reconcile", hookContext(fixture.workspace), [
        { command: fixture.command("env-check") },
      ]);
    } finally {
      delete process.env.PI_SECRET_TEST;
      delete process.env.USERPROFILE;
      delete process.env.WINDIR;
      delete process.env.SystemRoot;
    }
    const log = await readLog(fixture.workspace);
    expect(log[0]?.secret).toBeNull();
    expect(log[0]?.userprofile).toBeNull();
    expect(log[0]?.windir).toBeNull();
    expect(log[0]?.systemRoot).toBe("hook-systemroot-value");
  });

  it("kills a hook that exceeds its timeout", async () => {
    const fixture = await hookFixture();
    const startedAt = Date.now();
    const error = await runHooks("before_reconcile", hookContext(fixture.workspace), [
      { command: fixture.command("--sleep=60000"), timeoutMs: 250 },
    ]).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(HookFailureError);
    expect((error as HookFailureError).hook).toBe("before_reconcile");
    expect((error as HookFailureError).timedOut).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("bounds stdout and stderr and marks truncation", async () => {
    const fixture = await hookFixture();
    const executions = await runHooks("after_reconcile", hookContext(fixture.workspace), [
      { command: fixture.command("--print=100000", "--stderr=100000") },
    ]);

    const execution = executions[0];
    expect(execution?.stdout).toHaveLength(16 * 1024 + OUTPUT_TRUNCATION_MARKER.length);
    expect(execution?.stdout.endsWith(OUTPUT_TRUNCATION_MARKER)).toBe(true);
    expect(execution?.stderr).toHaveLength(16 * 1024 + OUTPUT_TRUNCATION_MARKER.length);
    expect(execution?.stderr.endsWith(OUTPUT_TRUNCATION_MARKER)).toBe(true);
  });

  it("records a warned failure and continues", async () => {
    const fixture = await hookFixture();
    const executions = await runHooks("before_reconcile", hookContext(fixture.workspace), [
      { command: fixture.command("--exit=3"), onFailure: "warn" },
      { command: fixture.command() },
    ]);

    expect(executions).toHaveLength(2);
    expect(executions[0]?.exitCode).toBe(3);
    expect(executions[1]?.exitCode).toBe(0);
    expect(await readLog(fixture.workspace)).toHaveLength(2);
  });

  it("throws a typed failure and stops on an aborting hook", async () => {
    const fixture = await hookFixture();
    const error = await runHooks("before_reconcile", hookContext(fixture.workspace), [
      { command: fixture.command("--exit=4") },
      { command: fixture.command() },
    ]).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(HookFailureError);
    const failure = error as HookFailureError;
    expect(failure.hook).toBe("before_reconcile");
    expect(failure.exitCode).toBe(4);
    expect(await readLog(fixture.workspace)).toHaveLength(1);
  });

  it("refuses hooks from an untrusted checkout", async () => {
    const fixture = await hookFixture();
    const error = await runHooks(
      "before_workspace_create",
      { ...hookContext(fixture.workspace), trusted: false },
      [{ command: fixture.command() }],
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(HookTrustError);
    expect((error as HookTrustError).hook).toBe("before_workspace_create");
    expect(await exists(join(fixture.workspace, "hook-log.jsonl"))).toBe(false);
  });

  it("accepts an empty definition list without requiring trust", async () => {
    const fixture = await hookFixture();
    const executions = await runHooks(
      "after_agent_finish",
      { ...hookContext(fixture.workspace), trusted: false },
      [],
    );
    expect(executions).toEqual([]);
  });

  it("cancels a running hook through an AbortSignal", async () => {
    const fixture = await hookFixture();
    const controller = new AbortController();
    runningAborts.push(controller);
    const startedAt = Date.now();
    const pending = runHooks(
      "before_agent_start",
      hookContext(fixture.workspace),
      [{ command: fixture.command("--sleep=60000") }],
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 150);

    const error = await pending.catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(HookAbortError);
    expect((error as HookAbortError).hook).toBe("before_agent_start");
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});
