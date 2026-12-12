import { type ChildProcess, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** Narrow a nullable value or fail the test with a clear message. */
export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error(`expected a value, received ${String(value)}`);
  }
  return value;
}

/** Absolute file URL of the registry entry point, importable from a child process fixture. */
export function registryModuleUrl(): string {
  return new URL("../../../src/core/registry/index.ts", import.meta.url).href;
}

export interface FixtureProcess {
  readonly pid: number;
  readonly child: ChildProcess;
  /** Resolve with the first buffered or future line matching `pattern`. */
  waitForLine(pattern: RegExp, timeoutMs?: number): Promise<string>;
  waitForExit(): Promise<number | null>;
  kill(signal?: NodeJS.Signals): void;
}

export interface FixtureOptions {
  /** Extra environment for the child process. */
  env?: Record<string, string>;
}

/**
 * Run a fixture script with `node` and expose line-based synchronisation so a test can
 * observe a child holding a lock or lease before acting on it.
 */
export function spawnFixture(
  scriptPath: string,
  args: readonly string[],
  options: FixtureOptions = {},
): FixtureProcess {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...options.env },
  });
  const pid = must(child.pid);
  const buffered: string[] = [];
  const pending: Array<{
    pattern: RegExp;
    resolve: (line: string) => void;
    reject: (e: Error) => void;
  }> = [];
  let stderr = "";
  let exited = false;

  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const settle = (line: string): void => {
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const waiter = pending[index];
      if (waiter?.pattern.test(line) === true) {
        pending.splice(index, 1);
        waiter.resolve(line);
      }
    }
  };

  const closeReader = createInterface({ input: must(child.stdout) });
  closeReader.on("line", (line: string) => {
    buffered.push(line);
    settle(line);
  });

  const exitPromise = new Promise<number | null>((resolve) => {
    child.on("exit", (code) => {
      exited = true;
      const error = new Error(
        `fixture ${scriptPath} exited (code ${String(code)}) before the expected line. stderr: ${stderr}`,
      );
      for (const waiter of pending.splice(0, pending.length)) waiter.reject(error);
      resolve(code);
    });
  });

  function waitForLine(pattern: RegExp, timeoutMs = 15_000): Promise<string> {
    const bufferedMatch = buffered.find((line) => pattern.test(line));
    if (bufferedMatch !== undefined) return Promise.resolve(bufferedMatch);
    if (exited) {
      return Promise.reject(new Error(`fixture already exited. stderr: ${stderr}`));
    }
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = pending.findIndex((entry) => entry.resolve === resolveOne);
        if (index >= 0) pending.splice(index, 1);
        reject(
          new Error(`timed out waiting for ${String(pattern)}. stdout: ${buffered.join(" | ")}`),
        );
      }, timeoutMs);
      const resolveOne = (line: string): void => {
        clearTimeout(timer);
        resolve(line);
      };
      pending.push({ pattern, resolve: resolveOne, reject });
    });
  }

  return {
    pid,
    child,
    waitForLine,
    waitForExit: () => exitPromise,
    kill: (signal: NodeJS.Signals = "SIGKILL") => {
      if (!exited) child.kill(signal);
    },
  };
}

/** Write a child fixture script into a temp directory and return its path. */
export function writeFixture(dir: string, name: string, source: string): string {
  const path = join(dir, name);
  writeFileSync(path, source, "utf8");
  return path;
}

/** Source of a fixture that acquires a repository lock and then holds it. */
export function holdingLockFixture(): string {
  return `
import { acquireRepoLock } from ${JSON.stringify(registryModuleUrl())};

const [lockDir, repositoryId] = process.argv.slice(2);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
try {
  const handle = acquireRepoLock(lockDir, repositoryId, { timeoutMs: 5000 });
  console.log("acquired:" + handle.token);
} catch (error) {
  console.log("refused:" + error.name);
  process.exit(0);
}
Atomics.wait(sleepBuffer, 0, 0, 120000);
`;
}

/** Source of a fixture that tries to acquire a repository lock and reports the outcome. */
export function tryingLockFixture(): string {
  return `
import { acquireRepoLock } from ${JSON.stringify(registryModuleUrl())};

const [lockDir, repositoryId, timeoutMs] = process.argv.slice(2);
try {
  const handle = acquireRepoLock(lockDir, repositoryId, { timeoutMs: Number(timeoutMs) });
  console.log("acquired:" + handle.token);
  handle.release();
} catch (error) {
  console.log("refused:" + error.name);
}
`;
}

/** Source of a fixture that acquires a writer lease and then holds it. */
export function holdingLeaseFixture(): string {
  return `
import { acquireLease, processStartMarker } from ${JSON.stringify(registryModuleUrl())};

const [dbPath, workspaceId, sessionId] = process.argv.slice(2);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
try {
  const lease = acquireLease(
    workspaceId,
    { sessionId, pid: process.pid, startMarker: processStartMarker(process.pid) },
    { dbPath },
  );
  console.log("acquired:" + lease.generation);
} catch (error) {
  console.log("refused:" + error.name);
  process.exit(0);
}
Atomics.wait(sleepBuffer, 0, 0, 120000);
`;
}

/** Source of a fixture that tries to acquire a writer lease and reports the outcome. */
export function tryingLeaseFixture(): string {
  return `
import { acquireLease, processStartMarker } from ${JSON.stringify(registryModuleUrl())};

const [dbPath, workspaceId, sessionId] = process.argv.slice(2);
try {
  const lease = acquireLease(
    workspaceId,
    { sessionId, pid: process.pid, startMarker: processStartMarker(process.pid) },
    { dbPath },
  );
  console.log("acquired:" + lease.generation);
} catch (error) {
  console.log("refused:" + error.name);
}
`;
}
