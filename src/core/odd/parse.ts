/**
 * Strict parser for the Gentle Shell ODD task file format (PRD 4.6).
 *
 * Supported shape:
 *
 *   # Title
 *   ## Specs
 *   - S<n>: text
 *   ## Tasks
 *   | ID | Specs | Work | Route | Status |
 *   |---|---|---|---|---|
 *   | T1 | S1,S2 | ... | worker | todo |
 *   ## Log
 *
 * Anything that does not match returns `progress: "unavailable"`: counts are never
 * fabricated from unparsed content. Task rows are located by header name, so extra
 * columns and column order do not matter as long as `ID` and `Status` exist.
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

export interface OddProgress {
  done: number;
  total: number;
}

export type OddProgressResult = OddProgress | "unavailable";

export interface ParsedOddTaskFile {
  /** Canonical repository-relative path. */
  path: string;
  title: string;
  specs: OddSpec[];
  tasks: OddTask[];
  progress: OddProgressResult;
}

const TITLE = /^#\s+(.+?)\s*$/;
const SECTION = /^##\s+(.+?)\s*$/;
const SPEC_BULLET = /^[-*]\s+(S\d+)\s*:\s*(.*)$/i;
const SEPARATOR_CELL = /^:?-+:?$/;
const SPEC_ID = /^S\d+$/i;

export function parseOddTaskFile(markdown: string, path: string): ParsedOddTaskFile {
  const canonicalPath = canonicalOddPath(path);
  const lines = splitLines(markdown);

  let title = "";
  let titleFound = false;
  let section = "";
  const specs: OddSpec[] = [];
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
        specs.push({ id: (specMatch[1] ?? "").toUpperCase(), text: specMatch[2] ?? "" });
      }
      continue;
    }

    if (section === "tasks") {
      taskSectionLines.push(line);
    }
  }

  const { tasks, progress } = parseTasks(taskSectionLines);

  return { path: canonicalPath, title, specs, tasks, progress };
}

function splitLines(markdown: string): string[] {
  return markdown.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function parseTasks(lines: string[]): { tasks: OddTask[]; progress: OddProgressResult } {
  const table = readFirstTable(lines);
  if (table === null) {
    return { tasks: [], progress: "unavailable" };
  }

  const header = splitRow(table[0] ?? "");
  const separator = splitRow(table[1] ?? "");
  if (separator.length === 0 || !separator.every((cell) => SEPARATOR_CELL.test(cell))) {
    return { tasks: [], progress: "unavailable" };
  }

  const columns = new Map<string, number>();
  header.forEach((cell, index) => {
    const key = cell.trim().toLowerCase();
    if (key !== "" && !columns.has(key)) columns.set(key, index);
  });

  const idColumn = columns.get("id");
  const statusColumn = columns.get("status");
  if (idColumn === undefined || statusColumn === undefined) {
    return { tasks: [], progress: "unavailable" };
  }

  const specsColumn = columns.get("specs");
  const workColumn = columns.get("work");
  const routeColumn = columns.get("route");

  const tasks: OddTask[] = [];
  for (const row of table.slice(2)) {
    const cells = splitRow(row);
    const id = cellAt(cells, idColumn);
    if (id === "") continue;

    tasks.push({
      id,
      specs: parseSpecIds(specsColumn === undefined ? "" : cellAt(cells, specsColumn)),
      work: workColumn === undefined ? "" : cellAt(cells, workColumn),
      route: routeColumn === undefined ? "" : cellAt(cells, routeColumn),
      status: cellAt(cells, statusColumn),
    });
  }

  return {
    tasks,
    progress: {
      done: tasks.filter((task) => isDoneStatus(task.status)).length,
      total: tasks.length,
    },
  };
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

function isDoneStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  if (normalized.includes("✅")) return true;
  const plain = normalized.replace(/[`*_"']/g, "").trim();
  return plain === "done" || plain === "[x]";
}
