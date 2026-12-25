/**
 * Gentle Shell per-session status, read from `<config home>/agent-status/*.json`.
 *
 * Each file is one session's heartbeat: `{state, pid, cwd, task?.title, updatedAt}` with state
 * `working` | `blocked` | `idle`, refreshed at least every 10 s. The panel maps a session to its
 * workspace by cwd, so entries are keyed by the cwd's realpath. Reading never throws: a missing
 * directory is an empty map and unreadable or corrupt files are skipped. An entry older than
 * `staleAfterMs` (default 10 s, the heartbeat interval) reads as `idle` whatever it last said,
 * because a session that stopped publishing is no longer working.
 */

import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type AgentState = "working" | "blocked" | "idle";

export interface AgentStatusEntry {
  state: AgentState;
  pid: number | null;
  /** Pi session running there, when Gentle Shell recorded it. */
  sessionId: string | null;
  /** cwd realpath this entry is keyed by. */
  cwd: string;
  taskTitle: string | null;
  updatedAt: number;
}

export interface ReadAgentStatusInput {
  /** Explicit config home; otherwise the environment precedence below applies. */
  configHome?: string | undefined;
  now?: number | undefined;
  staleAfterMs?: number | undefined;
}

const AGENT_STATES: ReadonlySet<string> = new Set(["working", "blocked", "idle"]);

/**
 * Config home precedence: `GENTLE_PI_CONFIG_HOME`, then `GENTLE_SHELL_CONFIG_HOME` (set by the
 * Gentle Shell launcher), then `~/.pi/gentle-ai`. An explicit home wins over the environment.
 */
export function resolveAgentStatusConfigHome(
  explicit?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  if (explicit !== undefined && explicit !== "") return explicit;
  const fromEnv = env.GENTLE_PI_CONFIG_HOME ?? env.GENTLE_SHELL_CONFIG_HOME;
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  return join(home, ".pi", "gentle-ai");
}

function parseUpdatedAt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function parseEntry(raw: unknown): AgentStatusEntry | null {
  if (raw === null || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.state !== "string" || !AGENT_STATES.has(record.state)) return null;
  if (typeof record.cwd !== "string" || record.cwd === "") return null;
  const updatedAt = parseUpdatedAt(record.updatedAt);
  if (updatedAt === null) return null;
  let cwd: string;
  try {
    cwd = realpathSync(record.cwd);
  } catch {
    cwd = resolve(record.cwd);
  }
  const task = record.task;
  const taskTitle =
    task !== null &&
    typeof task === "object" &&
    typeof (task as Record<string, unknown>).title === "string"
      ? ((task as Record<string, unknown>).title as string)
      : null;
  return {
    state: record.state as AgentState,
    pid: typeof record.pid === "number" && Number.isInteger(record.pid) ? record.pid : null,
    sessionId: typeof record.session === "string" && record.session !== "" ? record.session : null,
    cwd,
    taskTitle,
    updatedAt,
  };
}

/** Every fresh agent-status entry under the config home, one per file, never keyed. Never throws. */
export function listAgentStatusEntries(input: ReadAgentStatusInput = {}): AgentStatusEntry[] {
  const entries: AgentStatusEntry[] = [];
  const now = input.now ?? Date.now();
  const staleAfterMs = input.staleAfterMs ?? 10_000;
  const dir = join(resolveAgentStatusConfigHome(input.configHome), "agent-status");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return entries;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let entry: AgentStatusEntry | null;
    try {
      entry = parseEntry(JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown);
    } catch {
      continue;
    }
    if (entry === null) continue;
    if (now - entry.updatedAt > staleAfterMs) entry = { ...entry, state: "idle" };
    entries.push(entry);
  }
  return entries;
}

/** Entries keyed by cwd realpath; the newest entry per cwd wins, ties keep the later entry. */
export function agentStatusByCwd(
  entries: readonly AgentStatusEntry[],
): Map<string, AgentStatusEntry> {
  const byCwd = new Map<string, AgentStatusEntry>();
  for (const entry of entries) {
    const existing = byCwd.get(entry.cwd);
    if (existing === undefined || entry.updatedAt >= existing.updatedAt)
      byCwd.set(entry.cwd, entry);
  }
  return byCwd;
}

/** Read every agent-status file under the config home, keyed by cwd realpath. Never throws. */
export function readAgentStatus(input: ReadAgentStatusInput = {}): Map<string, AgentStatusEntry> {
  return agentStatusByCwd(listAgentStatusEntries(input));
}
