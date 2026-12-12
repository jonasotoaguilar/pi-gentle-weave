import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HELP_TEXT,
  parseLaunchArgs,
  runLauncher,
  type SpawnFactory,
} from "../../src/cli/launch.ts";
import {
  acquireLease,
  openRegistry,
  processStartMarker,
  releaseLease,
} from "../../src/core/registry/index.ts";
import { commitAll, makeRepo, type TestRepo } from "../core/git/helpers.ts";

const cleanups: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalStateDir = process.env.PI_WORKSPACES_STATE_DIR;
let repo: TestRepo;
let stateDir: string;
let agentDir: string;

beforeEach(async () => {
  repo = await makeRepo();
  await commitAll(repo.repo, "base");
  stateDir = await mkdtemp(join(tmpdir(), "pi-ws-cli-state-"));
  agentDir = await mkdtemp(join(tmpdir(), "pi-ws-cli-agent-"));
  cleanups.push(stateDir, agentDir);
  process.env.PI_WORKSPACES_STATE_DIR = stateDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(async () => {
  restoreEnv("PI_CODING_AGENT_DIR", originalAgentDir);
  restoreEnv("PI_WORKSPACES_STATE_DIR", originalStateDir);
  for (const dir of cleanups.splice(0)) await rm(dir, { recursive: true, force: true });
  await rm(repo.root, { recursive: true, force: true });
});

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    deps: {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
    },
  };
}

interface SpawnCall {
  command: string;
  args: string[];
  cwd: string;
}

function recordingSpawn(exitCode: number | null = 0): {
  spawn: SpawnFactory;
  calls: SpawnCall[];
} {
  const calls: SpawnCall[] = [];
  const spawn: SpawnFactory = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    return {
      on(event: string, listener: (code: number | null, signal: NodeJS.Signals | null) => void) {
        if (event === "exit") queueMicrotask(() => listener(exitCode, null));
        return this;
      },
    } as ReturnType<SpawnFactory>;
  };
  return { spawn, calls };
}

describe("parseLaunchArgs", () => {
  it("parses every launcher option and forwards the rest to Pi", () => {
    const parsed = parseLaunchArgs([
      "--new",
      "--name",
      "feature-x",
      "--base",
      "main",
      "--project",
      "/tmp/repo",
      "--print",
      "--",
      "--model",
      "x",
    ]);
    expect(parsed.error).toBeNull();
    expect(parsed.options).toEqual({
      newWorkspace: true,
      name: "feature-x",
      base: "main",
      project: "/tmp/repo",
      print: true,
      help: false,
    });
    expect(parsed.piArgs).toEqual(["--model", "x"]);
  });

  it("forwards unknown tokens to Pi from the first unknown token on", () => {
    const parsed = parseLaunchArgs(["-p", "hello", "--new"]);
    expect(parsed.options.newWorkspace).toBe(false);
    expect(parsed.piArgs).toEqual(["-p", "hello", "--new"]);
  });

  it("rejects options that are missing their value", () => {
    expect(parseLaunchArgs(["--name"]).error).toContain("--name");
    expect(parseLaunchArgs(["--base"]).error).toContain("--base");
    expect(parseLaunchArgs(["--project"]).error).toContain("--project");
  });
});

describe("runLauncher", () => {
  it("prints usage and exits without creating anything", async () => {
    const output = capture();
    const code = await runLauncher(["--help"], { cwd: repo.repo, ...output.deps });

    expect(code).toBe(0);
    expect(output.out.join("\n")).toContain(HELP_TEXT);
    expect(output.out.join("\n")).toContain("--print");
  });

  it("prints the managed workspace path and exits without spawning Pi", async () => {
    const output = capture();
    const { spawn, calls } = recordingSpawn();

    const code = await runLauncher(["--print", "--project", repo.repo], {
      ...output.deps,
      spawn,
    });

    expect(code).toBe(0);
    expect(calls).toHaveLength(0);
    const path = output.out.join("").trim();
    expect(path.startsWith(realpathSync(repo.root))).toBe(true);
    expect(path).not.toBe(realpathSync(repo.repo));
  });

  it("execs Pi in the workspace directory with the forwarded arguments", async () => {
    const output = capture();
    const { spawn, calls } = recordingSpawn(7);

    const code = await runLauncher(["--project", repo.repo, "--model", "x"], {
      ...output.deps,
      spawn,
    });

    expect(code).toBe(7);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("pi");
    expect(calls[0]?.args).toEqual(["--model", "x"]);
    expect(calls[0]?.cwd).not.toBe(realpathSync(repo.repo));
    expect(output.err.join("\n")).toContain("workspace");
  });

  it("is idempotent: a second run reuses the same workspace", async () => {
    const first = capture();
    await runLauncher(["--print", "--project", repo.repo], { ...first.deps });
    const firstPath = first.out.join("").trim();

    const second = capture();
    await runLauncher(["--print", "--project", repo.repo], { ...second.deps });
    const secondPath = second.out.join("").trim();

    expect(secondPath).toBe(firstPath);
    const registry = openRegistry(join(stateDir, "registry.db"));
    try {
      expect(registry.workspaces.list({ kind: "root" })).toHaveLength(1);
    } finally {
      registry.close();
    }
  });

  it("creates a fresh workspace with --new", async () => {
    const first = capture();
    await runLauncher(["--print", "--project", repo.repo], { ...first.deps });

    const second = capture();
    await runLauncher(["--print", "--new", "--project", repo.repo], { ...second.deps });

    expect(second.out.join("").trim()).not.toBe(first.out.join("").trim());
    const registry = openRegistry(join(stateDir, "registry.db"));
    try {
      expect(registry.workspaces.list({ kind: "root" })).toHaveLength(2);
    } finally {
      registry.close();
    }
  });

  it("refuses to run when the extension is disabled by configuration", async () => {
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ piWorkspaces: { enabled: false } }),
    );
    const output = capture();
    const { spawn, calls } = recordingSpawn();

    const code = await runLauncher(["--print", "--project", repo.repo], {
      ...output.deps,
      spawn,
    });

    expect(code).toBe(2);
    expect(calls).toHaveLength(0);
    expect(output.err.join("\n")).toContain("disabled");
  });

  it("refuses to start a second writer in a leased workspace", async () => {
    const first = capture();
    await runLauncher(["--print", "--project", repo.repo], { ...first.deps });
    const workspacePath = first.out.join("").trim();

    const registry = openRegistry(join(stateDir, "registry.db"));
    try {
      const workspace = registry.workspaces.list({ kind: "root" })[0];
      expect(workspace?.path).toBe(workspacePath);
      const lease = acquireLease(
        workspace?.id ?? "",
        { sessionId: "other", pid: process.pid, startMarker: processStartMarker(process.pid) },
        { dbPath: join(stateDir, "registry.db") },
      );

      const output = capture();
      const { spawn, calls } = recordingSpawn();
      const code = await runLauncher(["--print", "--project", repo.repo], {
        ...output.deps,
        spawn,
      });

      expect(code).toBe(1);
      expect(calls).toHaveLength(0);
      expect(output.err.join("\n")).toContain("leased");
      releaseLease(workspace?.id ?? "", lease.generation, {
        dbPath: join(stateDir, "registry.db"),
      });
    } finally {
      registry.close();
    }
  });

  it("refuses to run outside a Git repository", async () => {
    const outside = await mkdtemp(join(tmpdir(), "pi-ws-cli-outside-"));
    cleanups.push(outside);
    const output = capture();
    const { spawn, calls } = recordingSpawn();

    const code = await runLauncher(["--print", "--project", outside], {
      ...output.deps,
      spawn,
    });

    expect(code).toBe(2);
    expect(calls).toHaveLength(0);
    expect(output.err.join("\n")).toContain("Git repository");
  });

  it("reports a spawn failure instead of claiming Pi started", async () => {
    const output = capture();
    const spawn: SpawnFactory = () =>
      ({
        on(event: string, listener: (error: Error) => void) {
          if (event === "error") queueMicrotask(() => listener(new Error("spawn pi ENOENT")));
          return this;
        },
      }) as ReturnType<SpawnFactory>;

    const code = await runLauncher(["--project", repo.repo], { ...output.deps, spawn });

    expect(code).toBe(127);
    expect(output.err.join("\n")).toContain("spawn pi ENOENT");
  });
});
