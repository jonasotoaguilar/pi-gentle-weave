/**
 * Parser for Gentle Shell ODD task documents.
 *
 * Current format (gentle-shell upstream): a `## Tasks` bullet list where each task names its
 * commit SHA, e.g. `- T1 [x] S1 — ... Route: inline. Commit: `abc1234``. A task is done only
 * when its commit hash is present (7-40 hex characters with at least one letter and one digit;
 * existence is not verified here). Legacy pi-workspaces tables are still accepted as documented
 * compatibility: a `Commit` column uses the same SHA rule, and an old `Status` column keeps
 * recognizing `done`/`✅`/`[x]` as a fallback.
 *
 * `## Specs` and `## Log` bullets tolerate markdown emphasis and `:`, `-`, `—` separators.
 * A readable document with no recognizable tasks (no `## Tasks` section, an empty Tasks
 * section, or no recognizable task rows) reports `{ done: 0, total: 0 }` — zero tasks, which
 * is finished — instead of `"unavailable"`. `"unavailable"` remains only for synthetic
 * callers that fabricate no document at all; unreadable files never reach this parser.
 */

import { canonicalOddPath } from "./paths.ts";

export interface OddSpec {
  id: string;
  text: string;
}

export interface OddTask {
  id: string;
  specs: string[];
  work: string;
  route: string;
  status: string;
}

export interface OddLog {
  id: string;
  text: string;
}

export interface OddProgress {
  done: number;
  total: number;
}

export type OddProgressResult = OddProgress | "unavailable";

export interface ParsedOddDocument {
  title: string;
  specs: OddSpec[];
  logs: OddLog[];
  tasks: OddTask[];
  progress: OddProgressResult;
}

export interface ParsedOddTaskFile extends ParsedOddDocument {
  /** Canonical repository-relative path. */
  path: string;
}

export interface TaskTableColumns {
  id: number;
  specs: number | null;
  work: number | null;
  route: number | null;
  status: number | null;
  commit: number | null;
}

const TITLE = /^#\s+(.+?)\s*$/;
const SECTION = /^##\s+(.+?)\s*$/;
const SPEC_BULLET = /^(?:[-*]\s+)?(?:\*\*|__)?(S\d+)\b(?:\*\*|__)?\s*(?:[:—–-]\s*)?(.*)$/i;
const LOG_BULLET = /^(?:[-*]\s+)?(?:\*\*|__)?(L\d+)\b(?:\*\*|__)?\s*[:—–-]?\s*(.*)$/i;
const TASK_BULLET =
  /^[-*]\s+(?:\[[ xX]\]\s+)?(?:\*\*|__)?([A-Za-z]{1,4}\d+[a-z]?)(?:\*\*|__)?\b(.*)$/;
const TASK_ID = /^[A-Za-z]{1,4}\d+[a-z]?$/;
const SEPARATOR_CELL = /^:?-+:?$/;
const SPEC_ID = /^S\d+$/i;

const COLUMN_ALIASES: ReadonlyArray<[keyof Omit<TaskTableColumns, "id">, readonly string[]]> = [
  ["specs", ["specs", "spec"]],
  ["work", ["work", "description"]],
  ["route", ["route"]],
  ["status", ["status"]],
  ["commit", ["commit", "commits", "commit(s)", "sha", "commit hash"]],
];

function stripInlineMarkdown(value: string): string {
  return value.replace(/[`*_]/g, " ").replace(/["']/g, " ").trim();
}

/** Commit SHA-shaped tokens: 7-40 hex chars (a short SHA can be all digits, e.g. 1087389). */
export function commitShasInText(value: string): string[] {
  if (value.trim() === "") return [];
  const cleaned = stripInlineMarkdown(value);
  const found = new Set<string>();
  const pattern = /(?<![0-9a-f])[0-9a-f]{7,40}(?![0-9a-f])/gi;
  for (const match of cleaned.matchAll(pattern)) {
    found.add((match[0] ?? "").toLowerCase());
  }
  return [...found];
}

/** True for a SHA-shaped token: 7-40 hex chars with at least one letter and one digit. */
export function hasCommitSha(value: string): boolean {
  return commitShasInText(value).length > 0;
}

/** Commit SHAs recorded by one parsed task (Commit/Status cell or bullet body). */
export function taskCommitShas(task: OddTask): string[] {
  return [...new Set([...commitShasInText(task.status), ...commitShasInText(task.work)])];
}

/** Distinct commit SHAs recorded across all parsed tasks. */
export function oddCommitShas(tasks: readonly OddTask[]): string[] {
  return [...new Set(tasks.flatMap((task) => taskCommitShas(task)))];
}

/** Legacy old-ODD status compatibility (`done`, `done — ...`, `✅`, `[x]`). */
export function legacyDoneStatus(value: string): boolean {
  const normalized = stripInlineMarkdown(value).toLowerCase().trim();
  if (normalized === "") return false;
  if (normalized.includes("✅")) return true;
  if (normalized === "[x]" || normalized === "x") return true;
  return /^(?:done|completed|completado|merged|mergeado|mergeada|merge with|merged with)\b/.test(
    normalized,
  );
}

/** A status cell that explicitly says the task has not been finished yet. */
export function pendingStatus(value: string): boolean {
  const normalized = stripInlineMarkdown(value).toLowerCase().trim();
  if (normalized === "") return true;
  if (normalized === "[ ]" || normalized === "-" || normalized === "—") return true;
  if (/^\d+$/.test(normalized) || /^#\d+$/.test(normalized)) return true;
  return /^(?:todo|pending|blocked|waiting|wip|open|not started|in progress|in-progress|tbd|n\/a)\b/.test(
    normalized,
  );
}

/**
 * A prose cell in an explicit Status column: a recorded outcome is done unless it says it is
 * pending (`todo`, numeric placeholder, empty) — inline/verify tasks often carry a sentence or a
 * mention instead of a SHA. Never applied to a Commit column, where prose such as
 * `this branch`, `inline` or `worker` is a placeholder, not commit evidence.
 */
export function proseStatusDone(value: string): boolean {
  const normalized = stripInlineMarkdown(value).trim();
  if (normalized === "") return false;
  if (pendingStatus(normalized)) return false;
  return /[a-z]/i.test(normalized);
}

/**
 * Whether a task row is done: a commit SHA (in Commit/Status cell) is the base rule, and either
 * cell keeps its legacy done vocabulary as documented compatibility. A Commit-column cell counts
 * only on that evidence — placeholders (`this branch`, `inline`, `worker`, `pending`) are pending.
 * Prose counts only in an explicit Status column.
 */
export function taskRowDone(statusCell: string, commitCell: string): boolean {
  if (hasCommitSha(commitCell) || hasCommitSha(statusCell)) return true;
  if (legacyDoneStatus(statusCell) || legacyDoneStatus(commitCell)) return true;
  return proseStatusDone(statusCell);
}

/** Whether a task bullet is done: a commit SHA, a `[x]` checkbox, or done prose marks it. */
export function taskBulletDone(line: string): boolean {
  if (hasCommitSha(line)) return true;
  if (/^[-*]\s+\[[xX]\]/.test(line.trim())) return true;
  return legacyDoneStatus(line);
}

export function isOddTaskId(value: string): boolean {
  return TASK_ID.test(value.trim());
}

function headerKey(cell: string): string {
  return cell.toLowerCase().replace(/[`*_]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Locate task columns by header name. Legacy tables may label the ID column `Task` (with cells
 * like `T1`) and may use `Commit`/`Commits` instead of `Status`; both are accepted.
 */
export function resolveTaskTableColumns(
  headerCells: readonly string[],
  dataRows: readonly (readonly string[])[],
): TaskTableColumns | null {
  const keys = headerCells.map(headerKey);
  const find = (aliases: readonly string[]): number =>
    keys.findIndex((key) => aliases.includes(key));

  let id = find(["id", "task id"]);
  const taskColumn = find(["task"]);
  const workColumn = find(["work", "description"]);

  if (id < 0) {
    const candidate = taskColumn >= 0 ? taskColumn : 0;
    const cells = dataRows
      .map((row) => stripInlineMarkdown(row[candidate] ?? ""))
      .filter((cell) => cell !== "");
    if (cells.length > 0 && cells.every((cell) => isOddTaskId(cell))) id = candidate;
  }
  if (id < 0) return null;

  const resolved: TaskTableColumns = {
    id,
    specs: null,
    work: null,
    route: null,
    status: null,
    commit: null,
  };
  for (const [field, aliases] of COLUMN_ALIASES) {
    const index = find(aliases);
    if (index >= 0) resolved[field] = index;
  }
  if (resolved.work === null) {
    if (workColumn >= 0 && workColumn !== id) resolved.work = workColumn;
    else if (taskColumn >= 0 && taskColumn !== id) resolved.work = taskColumn;
  }
  if (resolved.status === null && resolved.commit === null) return null;
  return resolved;
}

export function parseOddDocument(markdown: string): ParsedOddDocument {
  const lines = splitLines(markdown);
  let title = "";
  let titleFound = false;
  let section = "";
  const specs: OddSpec[] = [];
  const logs: OddLog[] = [];
  const taskSectionLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();

    if (!titleFound) {
      const titleMatch = TITLE.exec(line);
      if (titleMatch !== null) {
        title = titleMatch[1] ?? "";
        titleFound = true;
        continue;
      }
    }

    const sectionMatch = SECTION.exec(line);
    if (sectionMatch !== null) {
      section = (sectionMatch[1] ?? "").toLowerCase();
      continue;
    }

    if (section === "specs") {
      const specMatch = SPEC_BULLET.exec(line);
      if (specMatch !== null) {
        specs.push({ id: (specMatch[1] ?? "").toUpperCase(), text: (specMatch[2] ?? "").trim() });
      }
      continue;
    }

    if (section === "log") {
      const logMatch = LOG_BULLET.exec(line);
      if (logMatch !== null) {
        logs.push({ id: (logMatch[1] ?? "").toUpperCase(), text: (logMatch[2] ?? "").trim() });
      }
      continue;
    }

    if (section === "tasks") {
      taskSectionLines.push(line);
    }
  }

  const { tasks, progress } = parseTasks(taskSectionLines);
  return { title, specs, logs, tasks, progress };
}

export function parseOddTaskFile(markdown: string, path: string): ParsedOddTaskFile {
  const canonicalPath = canonicalOddPath(path);
  return { path: canonicalPath, ...parseOddDocument(markdown) };
}

function splitLines(markdown: string): string[] {
  return markdown.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function parseTasks(lines: string[]): { tasks: OddTask[]; progress: OddProgressResult } {
  const table = readFirstTable(lines);
  if (table !== null) {
    const parsed = parseTaskTable(table);
    if (parsed !== null) return parsed;
  }
  const bullets = parseTaskBullets(lines);
  if (bullets !== null) return bullets;
  // Readable document, no recognizable task rows: zero tasks (0/0), finished — not unknown.
  return { tasks: [], progress: { done: 0, total: 0 } };
}

function parseTaskTable(lines: string[]): { tasks: OddTask[]; progress: OddProgressResult } | null {
  const header = splitRow(lines[0] ?? "");
  const separator = splitRow(lines[1] ?? "");
  if (separator.length === 0 || !separator.every((cell) => SEPARATOR_CELL.test(cell))) {
    return null;
  }
  const dataRows = lines.slice(2).map((row) => splitRow(row));
  const columns = resolveTaskTableColumns(header, dataRows);
  if (columns === null) return null;

  const tasks: OddTask[] = [];
  const explicitDone: boolean[] = [];
  for (const cells of dataRows) {
    const id = cellAt(cells, columns.id);
    if (id === "") continue;
    const statusCell = columns.status === null ? "" : cellAt(cells, columns.status);
    const commitCell = columns.commit === null ? "" : cellAt(cells, columns.commit);
    explicitDone.push(taskRowDone(statusCell, commitCell));
    tasks.push({
      id,
      specs: parseSpecIds(columns.specs === null ? "" : cellAt(cells, columns.specs)),
      work: columns.work === null ? "" : cellAt(cells, columns.work),
      route: columns.route === null ? "" : cellAt(cells, columns.route),
      status: statusCell !== "" ? statusCell : commitCell,
    });
  }
  // Tasks run in order and are not skipped: once a later task is done, every earlier row counts
  // as done too (inline/verify rows often carry prose instead of a commit SHA).
  let lastDone = -1;
  for (let index = 0; index < explicitDone.length; index += 1) {
    if (explicitDone[index] === true) lastDone = index;
  }
  return { tasks, progress: { done: lastDone + 1, total: tasks.length } };
}

function parseTaskBullets(
  lines: string[],
): { tasks: OddTask[]; progress: OddProgressResult } | null {
  const tasks: OddTask[] = [];
  const explicitDone: boolean[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    const match = TASK_BULLET.exec(line);
    if (match === null) continue;
    const id = (match[1] ?? "").toUpperCase();
    const rest = (match[2] ?? "").trim();
    const isDone = taskBulletDone(line);
    explicitDone.push(isDone);
    tasks.push({
      id,
      specs: parseSpecIds(rest),
      work: rest,
      route: parseRoute(rest),
      status: isDone ? "done" : "todo",
    });
  }
  if (tasks.length === 0) return null;
  let lastDone = -1;
  for (let index = 0; index < explicitDone.length; index += 1) {
    if (explicitDone[index] === true) lastDone = index;
  }
  return { tasks, progress: { done: lastDone + 1, total: tasks.length } };
}

function parseRoute(text: string): string {
  const match = /\bRoute\s*:\s*([A-Za-z][A-Za-z0-9 _-]*)/i.exec(text);
  return match === null ? "" : (match[1] ?? "").trim();
}

/** First run of consecutive table rows in the Tasks section, or null when there is none. */
function readFirstTable(lines: string[]): string[] | null {
  const start = lines.findIndex((line) => line.trimStart().startsWith("|"));
  if (start === -1) return null;

  const table: string[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!line.trimStart().startsWith("|")) break;
    table.push(line);
  }

  return table.length >= 2 ? table : null;
}

export function splitTableRow(line: string): string[] {
  return splitRow(line);
}

function splitRow(line: string): string[] {
  const trimmed = line.trim();
  const withoutLeading = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const body = withoutLeading.endsWith("|") ? withoutLeading.slice(0, -1) : withoutLeading;

  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] ?? "";
    if (char === "\\" && body[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (char === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current.trim());

  return cells;
}

function cellAt(cells: string[], index: number): string {
  return cells[index] ?? "";
}

function parseSpecIds(cell: string): string[] {
  return cell
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => SPEC_ID.test(part))
    .map((part) => part.toUpperCase());
}
