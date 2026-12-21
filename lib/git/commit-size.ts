/**
 * Commit-size reminder guard (S9, S10): detect `git commit` bash invocations and measure the
 * authored changed lines of HEAD, excluding lock files. Pure and Pi-independent.
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import type { RunGitOptions } from "./runner.ts";
import { runGit } from "./runner.ts";

/** Recommended maximum authored changed lines per commit. */
export const COMMIT_REMINDER_THRESHOLD = 400;
/** Hard maximum authored changed lines per commit. */
export const COMMIT_HARD_LIMIT = 800;

/** Lock file basenames excluded from the changed-lines count. */
export const LOCK_FILE_BASENAMES: ReadonlySet<string> = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Global git options that consume the following token as their value. */
const VALUE_GLOBAL_OPTIONS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--exec-path",
  "--config",
]);

/** Split a command into segments on `;`, `&&`, `||`, `|`, and newlines outside quotes. */
function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const flush = (): void => {
    segments.push(current);
    current = "";
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] as string;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      flush();
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "|") {
      flush();
      if (command[i + 1] === "|") i += 1;
      continue;
    }
    current += ch;
  }
  flush();
  return segments;
}

/** Tokenize a segment on whitespace, consuming quotes and backslash escapes. */
function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let hasCurrent = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  const flush = (): void => {
    if (hasCurrent) tokens.push(current);
    current = "";
    hasCurrent = false;
  };
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] as string;
    if (escaped) {
      current += ch;
      hasCurrent = true;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      hasCurrent = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      hasCurrent = true;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      else current += ch;
      hasCurrent = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasCurrent = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasCurrent = true;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    current += ch;
    hasCurrent = true;
  }
  flush();
  return tokens;
}

function isGitToken(token: string): boolean {
  return token === "git" || token.endsWith("/git");
}

function segmentIsGitCommit(segment: string): boolean {
  const tokens = tokenizeSegment(segment);
  let i = 0;
  while (i < tokens.length && ENV_ASSIGNMENT.test(tokens[i] as string)) i += 1;
  if (i >= tokens.length || !isGitToken(tokens[i] as string)) return false;
  i += 1;
  // Skip git global options before the subcommand.
  while (i < tokens.length) {
    const token = tokens[i] as string;
    if (token === "--") return false;
    if (!token.startsWith("-") || token === "-") break;
    if (VALUE_GLOBAL_OPTIONS.has(token)) {
      i += 2;
      continue;
    }
    // Attached-value short options such as `-Cdir` / `-ck=v` and `--opt=value` consume nothing more.
    i += 1;
  }
  if (i >= tokens.length || tokens[i] !== "commit") return false;
  i += 1;
  for (; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (token === "--dry-run" || token.startsWith("--dry-run=")) return false;
  }
  return true;
}

/**
 * True when a bash command contains a `git commit` invocation segment. Segments split on `;`,
 * `&&`, `||`, `|`, and newlines outside quotes; leading env assignments and git global options
 * before the subcommand are allowed. `git commit --dry-run` does not count.
 */
export function isGitCommitCommand(command: string): boolean {
  try {
    if (typeof command !== "string" || command.trim().length === 0) return false;
    return splitSegments(command).some((segment) => segmentIsGitCommit(segment));
  } catch {
    return false;
  }
}

function numstatBasename(rawPath: string): string {
  let p = rawPath.trim();
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  const arrow = p.lastIndexOf(" => ");
  if (arrow >= 0) p = p.slice(arrow + 4);
  if (p.endsWith("}")) p = p.slice(0, -1);
  const slash = p.lastIndexOf("/");
  return slash >= 0 ? p.slice(slash + 1) : p;
}

/**
 * Sum added + deleted lines over `git show --numstat --format=` output. Binary lines (`-`)
 * count 0 and paths whose basename is a lock file are skipped.
 */
export function parseCommitNumstat(text: string): number {
  try {
    if (typeof text !== "string" || text.length === 0) return 0;
    let total = 0;
    for (const line of text.split("\n")) {
      const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (trimmed.length === 0) continue;
      const firstTab = trimmed.indexOf("\t");
      if (firstTab < 0) continue;
      const secondTab = trimmed.indexOf("\t", firstTab + 1);
      if (secondTab < 0) continue;
      const addedText = trimmed.slice(0, firstTab);
      const deletedText = trimmed.slice(firstTab + 1, secondTab);
      const filePath = trimmed.slice(secondTab + 1);
      if (LOCK_FILE_BASENAMES.has(numstatBasename(filePath))) continue;
      const parseSide = (side: string): number => {
        if (side === "-") return 0;
        return /^\d+$/.test(side.trim()) ? Number.parseInt(side.trim(), 10) : 0;
      };
      // A line whose sides are neither `-` nor numbers is not a numstat line; parseSide gives 0.
      total += parseSide(addedText) + parseSide(deletedText);
    }
    return total;
  } catch {
    return 0;
  }
}

/** Whether this many authored changed lines should trigger the reminder (strictly over 400). */
export function shouldRemindCommit(lines: number): boolean {
  return lines > COMMIT_REMINDER_THRESHOLD;
}

/** The exact LLM-facing commit-size reminder sentence. */
export function commitReminderText(lines: number): string {
  return `Commit size reminder: this commit changed ${lines} authored lines. Split the next commit so each stays at most ${COMMIT_REMINDER_THRESHOLD} authored lines (hard maximum ${COMMIT_HARD_LIMIT}).`;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return path;
}

/**
 * Directory whose HEAD the last `git commit` of `command` produced (HEAD once the command ended):
 * follows `cd <dir>` segments and git's `-C <dir>` global options, so a commit run with `git -C`
 * or after `cd` reads the repository it actually committed in. Falls back to `cwd` when no
 * commit is recognized.
 */
export function commitRepoDir(command: string, cwd: string): string {
  try {
    if (typeof command !== "string" || command.trim().length === 0) return cwd;
    let dir = cwd;
    let result: string | null = null;
    for (const segment of splitSegments(command)) {
      const tokens = tokenizeSegment(segment);
      let start = 0;
      while (start < tokens.length && ENV_ASSIGNMENT.test(tokens[start] as string)) start += 1;
      const head = tokens[start];
      if (head === undefined) continue;
      if (head === "cd" && tokens[start + 1] !== undefined && !tokens[start + 1]?.startsWith("-")) {
        dir = resolve(dir, expandHome(tokens[start + 1] as string));
        continue;
      }
      if (!isGitToken(head)) continue;
      let i = start + 1;
      let candidate = dir;
      while (i < tokens.length) {
        const token = tokens[i] as string;
        if (token === "--") break;
        if (!token.startsWith("-") || token === "-") break;
        if (token === "-C") {
          const value = tokens[i + 1];
          if (value !== undefined) candidate = resolve(candidate, expandHome(value));
          i += 2;
          continue;
        }
        if (token.startsWith("-C") && token.length > 2) {
          candidate = resolve(candidate, expandHome(token.slice(2)));
          i += 1;
          continue;
        }
        if (VALUE_GLOBAL_OPTIONS.has(token)) {
          i += 2;
          continue;
        }
        i += 1;
      }
      if (tokens[i] === "commit") result = candidate;
    }
    return result ?? cwd;
  } catch {
    return cwd;
  }
}

/** The reminder text when the threshold is exceeded, else null. */
export function commitSizeReminder(lines: number): string | null {
  return shouldRemindCommit(lines) ? commitReminderText(lines) : null;
}

/** The runner shape used by {@link readHeadCommitLines} (compatible with `runGit`). */
export type CommitGitRunner = (
  cwd: string,
  args: readonly string[],
  options?: RunGitOptions,
) => Promise<{ stdout: string; stderr: string; code: number }>;

/**
 * Authored changed lines of HEAD via `git show --numstat --format= HEAD`, excluding lock files.
 * Returns null on any failure and never throws.
 */
export async function readHeadCommitLines(
  cwd: string,
  run: CommitGitRunner = runGit,
): Promise<number | null> {
  try {
    const result = await run(cwd, ["show", "--numstat", "--format=", "HEAD"], {
      allowFailure: true,
    });
    if (result?.code !== 0) return null;
    return parseCommitNumstat(result.stdout ?? "");
  } catch {
    return null;
  }
}
