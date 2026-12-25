/**
 * User hook runner: deterministic order, per-hook timeout, cancellation, bounded
 * output, explicit abort/warn failure policy and repository-script trust. Pi-independent.
 */

import { spawn } from "node:child_process";
import type { HookDefinition, HookName } from "../config.ts";
import type { AgentRole, RepositoryId, SessionId, SnapshotId, WorkspaceId } from "../types.ts";

/** Every configured hook name, in declaration order. */
export const HOOK_NAMES: readonly HookName[] = [
  "before_workspace_create",
  "after_workspace_create",
  "before_agent_start",
  "after_agent_finish",
  "before_reconcile",
  "after_reconcile",
  "on_conflict",
  "before_workspace_remove",
  "after_workspace_remove",
  "on_workspace_resume",
  "before_workspace_move",
  "after_workspace_move",
];

/** Hooks that run when a workspace is created. Explore never creates one. */
export const WORKSPACE_CREATION_HOOKS: readonly HookName[] = [
  "before_workspace_create",
  "after_workspace_create",
];

export const DEFAULT_HOOK_TIMEOUT_MS = 30_000;
export const DEFAULT_HOOK_OUTPUT_LIMIT_BYTES = 16 * 1024;
export const OUTPUT_TRUNCATION_MARKER = "\n[pi-workspaces: output truncated]";

/** Process environment keys a hook inherits; everything else (tokens, keys) stays private. */
const SAFE_HOOK_ENV_KEYS: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "USERPROFILE",
  "SHELL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "WINDIR",
];

function hookProcessEnv(name: HookName, context: HookContext): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_HOOK_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...hookEnvironment(name, context) };
}

/**
 * The creation hooks an agent role triggers. Exploration uses the parent workspace read-only, so it
 * never runs workspace-creation hooks.
 */
export function workspaceHooksFor(role: AgentRole): readonly HookName[] {
  return role === "explore" ? [] : WORKSPACE_CREATION_HOOKS;
}

/** Hook context exposed to commands. It carries identifiers and paths, never secret values. */
export interface HookContext {
  role: AgentRole;
  repositoryId: RepositoryId;
  /** Directory the hook command runs in. */
  workspacePath: string;
  workspaceId?: WorkspaceId;
  parentWorkspaceId?: WorkspaceId;
  sessionId?: SessionId;
  snapshotId?: SnapshotId;
  parentPath?: string;
  /** Operation status known at hook time (for example "provisioned"). */
  status?: string;
  /**
   * Explicit trust for repository-provided scripts. Hook commands are refused unless this is
   * `true`, so hooks from newly checked-out untrusted branches never run.
   */
  trusted?: boolean;
}

export interface HookExecution {
  name: HookName;
  command: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Bounded stdout, with `OUTPUT_TRUNCATION_MARKER` appended when truncated. */
  stdout: string;
  /** Bounded stderr, with `OUTPUT_TRUNCATION_MARKER` appended when truncated. */
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

export interface RunHooksOptions {
  /** Default per-hook timeout when a definition does not set one. */
  timeoutMs?: number;
  /** Default failure policy when a definition does not set one. */
  onFailure?: "abort" | "warn";
  /** Cancels the current and remaining hooks. */
  signal?: AbortSignal;
  maxOutputBytes?: number;
  now?: () => number;
}

/** A hook failed and the abort policy applies. Names the hook, never the environment. */
export class HookFailureError extends Error {
  readonly hook: HookName;
  readonly command: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;

  constructor(hook: HookName, execution: HookExecution, message?: string) {
    super(
      message ??
        `Hook "${hook}" failed (${execution.timedOut ? "timeout" : `exit ${execution.exitCode ?? "unknown"}`}): ${execution.command}`,
    );
    this.name = "HookFailureError";
    this.hook = hook;
    this.command = execution.command;
    this.exitCode = execution.exitCode;
    this.timedOut = execution.timedOut;
    this.stdout = execution.stdout;
    this.stderr = execution.stderr;
  }
}

/** Hooks were refused because the checkout is not explicitly trusted. */
export class HookTrustError extends Error {
  readonly hook: HookName;

  constructor(hook: HookName) {
    super(`Refusing to run hook "${hook}": repository hooks require an explicit trusted context`);
    this.name = "HookTrustError";
    this.hook = hook;
  }
}

/** Hook execution was cancelled through an AbortSignal. */
export class HookAbortError extends Error {
  readonly hook: HookName;

  constructor(hook: HookName) {
    super(`Hook "${hook}" was cancelled`);
    this.name = "HookAbortError";
    this.hook = hook;
  }
}

const ENV_MAPPING = {
  workspaceId: "PI_WORKSPACE_ID",
  parentWorkspaceId: "PI_WORKSPACE_PARENT_ID",
  sessionId: "PI_WORKSPACE_SESSION_ID",
  snapshotId: "PI_WORKSPACE_SNAPSHOT_ID",
  parentPath: "PI_WORKSPACE_PARENT_PATH",
  status: "PI_WORKSPACE_STATUS",
} as const;

/** Environment variables describing the hook and its context (no secret values). */
export function hookEnvironment(name: HookName, context: HookContext): Record<string, string> {
  const environment: Record<string, string> = {
    PI_WORKSPACE_HOOK_NAME: name,
    PI_WORKSPACE_ROLE: context.role,
    PI_WORKSPACE_REPOSITORY_ID: context.repositoryId,
    PI_WORKSPACE_PATH: context.workspacePath,
    PI_WORKSPACE_TRUSTED: context.trusted === true ? "1" : "0",
  };
  for (const [field, variable] of Object.entries(ENV_MAPPING) as Array<
    [keyof typeof ENV_MAPPING, string]
  >) {
    const value = context[field];
    if (value !== undefined) environment[variable] = value;
  }
  return environment;
}

/** JSON document written to a hook's stdin. */
export function hookPayload(name: HookName, context: HookContext): string {
  return `${JSON.stringify({ hook: name, context }, null, 2)}\n`;
}

interface BoundedBuffer {
  push(chunk: Buffer): void;
  text(): string;
}

function createBoundedBuffer(limit: number): BoundedBuffer {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (size >= limit) {
        truncated = true;
        return;
      }
      const room = limit - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        size += room;
        truncated = true;
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    },
    text() {
      const text = Buffer.concat(chunks).toString("utf8");
      return truncated ? `${text}${OUTPUT_TRUNCATION_MARKER}` : text;
    },
  };
}

function runOne(
  name: HookName,
  definition: HookDefinition,
  context: HookContext,
  options: RunHooksOptions,
): Promise<HookExecution> {
  const timeoutMs = definition.timeoutMs ?? options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  const limit = options.maxOutputBytes ?? DEFAULT_HOOK_OUTPUT_LIMIT_BYTES;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const cwd = context.workspacePath;
  const stdout = createBoundedBuffer(limit);
  const stderr = createBoundedBuffer(limit);

  return new Promise<HookExecution>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(definition.command, {
        cwd,
        env: hookProcessEnv(name, context),
        shell: true,
        // A dedicated process group lets a timed-out hook kill its whole shell pipeline.
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }

    let timedOut = false;
    let aborted = false;
    let spawnError: string | null = null;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      const execution: HookExecution = {
        name,
        command: definition.command,
        exitCode,
        signal,
        stdout: stdout.text(),
        stderr: spawnError === null ? stderr.text() : `${stderr.text()}${spawnError}`,
        timedOut,
        aborted,
        durationMs: Math.max(0, now() - startedAt),
      };
      resolve(execution);
    };

    const terminate = (): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      const signal = (value: NodeJS.Signals): void => {
        if (process.platform !== "win32") {
          try {
            process.kill(-pid, value);
            return;
          } catch {
            // Fall back to the direct child when the group is already gone.
          }
        }
        child.kill(value);
      };
      signal("SIGTERM");
      killTimer = setTimeout(() => signal("SIGKILL"), 500);
    };

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      spawnError = error.message;
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdin?.on("error", () => undefined);
    child.stdin?.end(hookPayload(name, context));
  });
}

/**
 * Run the hooks defined for `name` in definition order.
 *
 * Every hook runs in `context.workspacePath` with the context on stdin and in its environment.
 * A failing hook throws `HookFailureError` under the `abort` policy and is recorded under `warn`.
 * Aborting the signal kills the running hook and throws `HookAbortError`.
 */
export async function runHooks(
  name: HookName,
  context: HookContext,
  definitions: readonly HookDefinition[] = [],
  options: RunHooksOptions = {},
): Promise<HookExecution[]> {
  if (definitions.length > 0 && context.trusted !== true) throw new HookTrustError(name);
  const executions: HookExecution[] = [];
  for (const definition of definitions) {
    if (options.signal?.aborted) throw new HookAbortError(name);
    if (typeof definition.command !== "string" || definition.command.trim().length === 0) {
      throw new HookFailureError(
        name,
        {
          name,
          command: definition.command,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          aborted: false,
          durationMs: 0,
        },
        `Hook "${name}" has no command to run`,
      );
    }

    const execution = await runOne(name, definition, context, options);
    executions.push(execution);
    if (execution.aborted) throw new HookAbortError(name);
    if (execution.timedOut || execution.exitCode !== 0) {
      const policy = definition.onFailure ?? options.onFailure ?? "abort";
      if (policy === "abort") throw new HookFailureError(name, execution);
    }
  }
  return executions;
}
