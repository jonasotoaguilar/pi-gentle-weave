#!/usr/bin/env node
/**
 * `pi-workspaces` launcher: the supported alternative to lazy first-prompt routing.
 *
 * Pi 1.10 cannot defer the first prompt or rebuild a running session on another cwd, so the
 * extension forbids writing in the primary checkout. This launcher resolves the repository and
 * configuration, creates (or reuses) a managed root workspace, and execs Pi inside it with the
 * remaining arguments. It is idempotent, never runs Pi in the primary checkout, and an
 * interrupted creation is recovered by the lifecycle journal on the next run.
 *
 *   pi-workspaces [--new] [--name <name>] [--base <rev>] [--project <path>] [--print] [--help]
 *                 [-- <pi args...>]
 */

import { spawn as nodeSpawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { WorkspaceConfig } from "../core/config.ts";
import { resolveRepository } from "../core/git/index.ts";
import { createRootWorkspace, reconcileOnStartup } from "../core/lifecycle/index.ts";
import {
  defaultStateDir,
  getLease,
  isOwnerAlive,
  openRegistry,
  type Registry,
} from "../core/registry/index.ts";
import type { WorkspaceRecord } from "../core/types.ts";
import { resolveConfig } from "../pi/config.ts";

/** Pi executable started inside the workspace. */
export const PI_BIN = "pi";

export const HELP_TEXT = `Usage: pi-workspaces [options] [-- pi args...]

Starts Pi inside a managed workspace instead of the protected primary checkout.

Options:
  --new             Create a fresh workspace instead of reusing the latest managed one
  --name <name>     Create or reuse a named workspace
  --base <rev>      Base revision for a newly created workspace (default: configured base, then HEAD)
  --project <path>  Repository to resolve (default: current directory)
  --print           Print the workspace path and exit without starting Pi
  -h, --help        Show this help

Everything after -- or the first unknown argument is passed to Pi unchanged.
Exit codes: 0 success, 1 workspace/lease failure, 2 usage or configuration refusal,
127 Pi could not be started.
`;

export interface LaunchOptions {
  newWorkspace: boolean;
  name: string | null;
  base: string | null;
  project: string | null;
  print: boolean;
  help: boolean;
}

export interface ParsedLaunchArgs {
  options: LaunchOptions;
  piArgs: string[];
  error: string | null;
}

/** Parse launcher flags; the first unknown token starts the arguments forwarded to Pi. */
export function parseLaunchArgs(argv: readonly string[]): ParsedLaunchArgs {
  const options: LaunchOptions = {
    newWorkspace: false,
    name: null,
    base: null,
    project: null,
    print: false,
    help: false,
  };
  const piArgs: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") {
      piArgs.push(...argv.slice(index + 1));
      break;
    }
    switch (token) {
      case "--help":
      case "-h":
        options.help = true;
        return { options, piArgs: [], error: null };
      case "--print":
        options.print = true;
        break;
      case "--new":
        options.newWorkspace = true;
        break;
      case "--name":
      case "--base":
      case "--project": {
        const value = argv[index + 1];
        if (value === undefined || value === "") {
          return { options, piArgs, error: `${token} requires a value` };
        }
        if (token === "--name") options.name = value;
        else if (token === "--base") options.base = value;
        else options.project = value;
        index += 1;
        break;
      }
      default:
        piArgs.push(token, ...argv.slice(index + 1));
        return { options, piArgs, error: null };
    }
  }
  return { options, piArgs, error: null };
}

export interface SpawnedChild {
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type SpawnFactory = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: "inherit" },
) => SpawnedChild;

export interface LauncherDeps {
  /** Directory the launcher runs from; defaults to `process.cwd()`. */
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  /** Test seam; production uses `node:child_process.spawn` with inherited stdio. */
  spawn?: SpawnFactory;
  /** Durable state directory; defaults to `PI_WORKSPACES_STATE_DIR` or the user state dir. */
  stateDir?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canonical(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function liveLease(registry: Registry, workspaceId: string) {
  const lease = getLease(workspaceId, { dbPath: registry.dbPath });
  if (lease === null) return null;
  return isOwnerAlive({ pid: lease.ownerPid, startMarker: lease.ownerStartMarker }) ? lease : null;
}

function reusableWorkspace(
  registry: Registry,
  repositoryId: string,
  name: string | null,
): WorkspaceRecord | null {
  const candidates = registry.workspaces
    .list({ repositoryId, kind: "root" })
    .filter(
      (workspace) => workspace.lifecycle === "active" || workspace.lifecycle === "provisional",
    )
    .filter((workspace) => name === null || workspace.displayName === name)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return candidates[0] ?? null;
}

function exitCodeForSignal(signal: NodeJS.Signals | null): number {
  if (signal === null) return 1;
  const number = (osConstants.signals as Record<string, number | undefined>)[signal];
  return 128 + (number ?? 0);
}

function runPi(
  spawn: SpawnFactory,
  args: string[],
  cwd: string,
  stderr: (text: string) => void,
): Promise<number> {
  return new Promise((resolveCode) => {
    let settled = false;
    const child = spawn(PI_BIN, args, { cwd, stdio: "inherit" });
    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      resolveCode(code ?? exitCodeForSignal(signal));
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      stderr(`pi-workspaces: could not start ${PI_BIN}: ${error.message}\n`);
      resolveCode(127);
    });
  });
}

function loadConfig(project: string): WorkspaceConfig {
  try {
    return resolveConfig(SettingsManager.create(project).getSettings());
  } catch {
    return resolveConfig();
  }
}

/**
 * Resolve, create or reuse the workspace and either print it or start Pi inside it.
 * Returns the process exit code.
 */
export async function runLauncher(
  argv: readonly string[],
  deps: LauncherDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const spawn = deps.spawn ?? (nodeSpawn as unknown as SpawnFactory);
  const cwd = deps.cwd ?? process.cwd();

  const parsed = parseLaunchArgs(argv);
  if (parsed.options.help) {
    stdout(HELP_TEXT);
    return 0;
  }
  if (parsed.error !== null) {
    stderr(`pi-workspaces: ${parsed.error}\n\n${HELP_TEXT}`);
    return 2;
  }

  const project = resolve(cwd, parsed.options.project ?? ".");
  const config = loadConfig(project);
  if (!config.enabled) {
    stderr(
      "pi-workspaces: workspace isolation is disabled by configuration (piWorkspaces.enabled=false); refusing to run Pi in the primary checkout. Enable it or start Pi directly if isolation is not wanted.\n",
    );
    return 2;
  }

  let repositoryInfo: Awaited<ReturnType<typeof resolveRepository>>;
  try {
    repositoryInfo = await resolveRepository(project);
  } catch (error) {
    stderr(`pi-workspaces: not a Git repository: ${project} (${errorMessage(error)})\n`);
    return 2;
  }

  const stateDir = deps.stateDir ?? defaultStateDir();
  const registry = openRegistry(join(stateDir, "registry.db"));
  try {
    const repository = registry.repositories.upsert({
      commonDir: repositoryInfo.commonDir,
      primaryPath: repositoryInfo.primaryPath,
    });
    try {
      await reconcileOnStartup({ registry, config, repoPath: project, lockDir: stateDir });
    } catch (error) {
      stderr(
        `pi-workspaces: startup recovery failed (${errorMessage(error)}); refusing to create another workspace until the journal is reconciled. Run /workspace-status inside Pi, or retry.\n`,
      );
      return 1;
    }

    let workspace =
      parsed.options.newWorkspace === true
        ? null
        : reusableWorkspace(registry, repository.id, parsed.options.name);
    if (workspace !== null) {
      const lease = liveLease(registry, workspace.id);
      if (lease !== null) {
        stderr(
          `pi-workspaces: workspace ${workspace.displayName} (${workspace.path}) is leased by pid ${lease.ownerPid} (session ${lease.ownerSessionId}); refusing to start a second writer. Use --new for a separate workspace.\n`,
        );
        return 1;
      }
      if (parsed.options.base !== null) {
        stderr(
          `pi-workspaces: --base only applies when a workspace is created; reusing ${workspace.path}.\n`,
        );
      }
    } else {
      try {
        workspace = await createRootWorkspace({
          registry,
          config,
          lockDir: stateDir,
          repoPath: project,
          name: parsed.options.name,
          base: parsed.options.base,
          provenance: "automatic",
        });
      } catch (error) {
        stderr(`pi-workspaces: could not create a workspace: ${errorMessage(error)}\n`);
        return 1;
      }
    }

    if (canonical(workspace.path) === canonical(repositoryInfo.primaryPath)) {
      stderr(
        "pi-workspaces: resolved workspace is the primary checkout; refusing to start Pi there. Create a separate workspace with --new.\n",
      );
      return 1;
    }

    registry.workspaces.touch(workspace.id);

    if (parsed.options.print) {
      stdout(`${workspace.path}\n`);
      return 0;
    }

    stderr(`pi-workspaces: workspace ${workspace.path}\n`);
    return await runPi(spawn, [...parsed.piArgs], workspace.path, stderr);
  } finally {
    registry.close();
  }
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return canonical(entry) === canonical(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  void runLauncher(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
