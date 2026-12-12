/**
 * Startup discovery of the project's existing Pi sessions (PRD 4.2).
 *
 * Pi records every conversation as a JSONL file in its session directory, grouped one level below
 * it as `--<working directory>--/<file>`. Discovery imports the sessions recorded for this
 * repository once per `session_start`, read-only: it never creates a workspace and never writes,
 * renames or deletes a session file. The import itself is the core, non-destructive
 * `discoverProjectSessions`, which bounds its reads to the header and a 64 KiB tail per file.
 *
 * The session directory is derived from a supported Pi surface, in the order Pi resolves it:
 * the current session file (which also reflects `--session-dir`), `PI_CODING_AGENT_SESSION_DIR`,
 * and the `sessionDir` setting. When none is available discovery is skipped silently; only
 * `/workspace-status` reports why, so an unavailable runtime never delays or blocks a session.
 */

import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Registry } from "../core/registry/index.ts";
import { discoverProjectSessions } from "../core/session/index.ts";
import type { RepositoryId } from "../core/types.ts";
import type { PiNotice } from "./api.ts";
import type { DiscoveryState, SessionDirSource } from "./runtime.ts";

/** A session directory Pi uses, and which supported surface it came from. */
export interface SessionDirectory {
  dir: string;
  source: SessionDirSource;
  /**
   * True when Pi stores one directory per working directory (`<dir>/--<cwd>--/<file>`), false when
   * it writes every session of every cwd straight into `dir` (a configured `--session-dir`).
   */
  grouped: boolean;
}

export interface DiscoveryOutcome {
  state: DiscoveryState;
  /** The single coalesced notice, or null when nothing was imported or skipped. */
  notice: PiNotice | null;
}

export interface DiscoveryInput {
  /** Resolved session directory, or null when no supported Pi surface names one. */
  sessionDir: SessionDirectory | null;
  registry: Registry;
  repositoryId: RepositoryId;
  repoPath: string;
  /** The session that is starting; importing it is not reported as a change. */
  currentSessionId: string;
}

/** Distinct skip reasons kept in the notice; the rest are counted. */
const MAX_REASONS = 3;

/**
 * Skipped-file signature already reported per database and session directory. A start that finds
 * the same sessions and the same skip reasons as the previous one has nothing to report, so a
 * persistent skip (for example a file that is not a Pi session) is not re-announced every start.
 */
const reportedSkips = new Map<string, string>();

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Pi groups a working directory's session files one level below the session directory. */
function isProjectGroup(name: string): boolean {
  return name.startsWith("--") && name.endsWith("--") && name.length > 4;
}

function settingsSessionDir(settings: unknown): string | null {
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return null;
  return nonEmpty((settings as Record<string, unknown>).sessionDir);
}

/**
 * Resolve the session directory from Pi's supported surfaces, or null when it cannot be
 * determined. The current session file wins: it is the directory Pi actually wrote to, including
 * a `--session-dir` override that an extension cannot otherwise observe.
 */
export function resolveSessionDirectory(input: {
  sessionFile: string | null;
  settings: unknown;
  cwd: string;
}): SessionDirectory | null {
  const file = nonEmpty(input.sessionFile);
  if (file !== null) {
    const parent = dirname(resolve(file));
    const grouped = isProjectGroup(basename(parent));
    return {
      dir: grouped ? dirname(parent) : parent,
      source: "session-file",
      grouped,
    };
  }
  const fromEnvironment = nonEmpty(process.env.PI_CODING_AGENT_SESSION_DIR);
  if (fromEnvironment !== null) {
    return { dir: resolve(fromEnvironment), source: "environment", grouped: false };
  }
  const fromSettings = settingsSessionDir(input.settings);
  if (fromSettings !== null) {
    return {
      dir: isAbsolute(fromSettings) ? fromSettings : resolve(input.cwd, fromSettings),
      source: "settings",
      grouped: false,
    };
  }
  return null;
}

/**
 * Directory that receives the routed session file of `workspacePath`, following Pi's own layout:
 * the workspace cwd's own project group when Pi groups sessions per working directory, otherwise
 * the configured flat directory. The encoding is the one Pi uses for `<dir>/--<cwd>--`.
 */
export function routedSessionDirectory(input: {
  sessionDirectory: SessionDirectory;
  workspacePath: string;
}): string {
  if (!input.sessionDirectory.grouped) return input.sessionDirectory.dir;
  const encoded = input.workspacePath.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  return join(input.sessionDirectory.dir, `--${encoded}--`);
}

function unavailableState(sessionDir: SessionDirectory | null, reason: string): DiscoveryState {
  return {
    sessionDir: sessionDir?.dir ?? null,
    source: sessionDir?.source ?? null,
    imported: 0,
    skipped: 0,
    unavailable: reason,
  };
}

function skipSignature(skipped: readonly { file: string; reason: string }[]): string {
  return skipped
    .map((entry) => `${entry.file}\n${entry.reason}`)
    .sort()
    .join("\n");
}

function describeReasons(reasons: readonly string[]): string {
  const unique = [...new Set(reasons)];
  const shown = unique.slice(0, MAX_REASONS);
  const rest = unique.length - shown.length;
  return rest > 0 ? `${shown.join("; ")} (+${rest} more)` : shown.join("; ");
}

/**
 * Discover and import the project's sessions once. An absent or unreadable session directory, or
 * an import that fails, degrades to a quiet skip: the session is never blocked, and the reason is
 * available through `/workspace-status`.
 */
export async function discoverSessions(input: DiscoveryInput): Promise<DiscoveryOutcome> {
  const sessionDir = input.sessionDir;
  if (sessionDir === null) {
    return {
      state: unavailableState(
        null,
        "the Pi session directory could not be determined from the current session file, PI_CODING_AGENT_SESSION_DIR or the sessionDir setting",
      ),
      notice: null,
    };
  }

  try {
    const result = await discoverProjectSessions({
      sessionDir: sessionDir.dir,
      repoPath: input.repoPath,
      registry: input.registry,
    });
    // The conversation that is starting is not a discovery result to announce.
    const added = result.importReport.added.filter(
      (entry) => entry.sessionId !== input.currentSessionId,
    );
    const skipped = result.importReport.skipped.filter(
      (entry) => entry.sessionId !== input.currentSessionId,
    );
    const state: DiscoveryState = {
      sessionDir: sessionDir.dir,
      source: sessionDir.source,
      imported: added.length,
      skipped: skipped.length,
      unavailable: null,
    };
    const key = `${input.registry.dbPath}\n${sessionDir.dir}`;
    const signature = skipSignature(skipped);
    const unchangedSkips = signature === (reportedSkips.get(key) ?? "");
    reportedSkips.set(key, signature);
    if (added.length === 0 && skipped.length === 0) return { state, notice: null };
    if (added.length === 0 && unchangedSkips) return { state, notice: null };
    const reasons =
      skipped.length === 0 ? "" : ` (${describeReasons(skipped.map((entry) => entry.reason))})`;
    return {
      state,
      notice: {
        kind: "info",
        message: `pi-workspaces: session discovery imported ${added.length} session(s), skipped ${skipped.length}${reasons}.`,
      },
    };
  } catch (error) {
    return {
      state: unavailableState(
        sessionDir,
        `the Pi session directory ${sessionDir.dir} could not be read (${
          error instanceof Error ? error.message : String(error)
        })`,
      ),
      notice: null,
    };
  }
}
