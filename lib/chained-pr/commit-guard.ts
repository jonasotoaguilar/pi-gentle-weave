/**
 * Always-active `git commit` description guard for bash tool calls.
 *
 * Parses a bash command string into `git commit` invocations (respecting
 * shell quoting and the separators `;`, `&&`, `||`, `|`, `&` and newlines),
 * resolves each commit's message from `-m`/`--message` (repeated parts are
 * joined with blank lines, as git does) or `-F`/`--file` (read relative to
 * the effective cwd, honouring `git -C <dir>`), and validates it with
 * {@link missingDescriptionSections}, and checks the subject matches the
 * conventional-commit format. Every commit must carry a conventional
 * subject and both the `What and why` and `How it was tested` sections; `--amend --no-edit`
 * without a new message is allowed because the message is unchanged (the
 * chained-PR preflight still validates that existing message).
 *
 * This module never throws: malformed input is blocked conservatively
 * when it looks like a commit, and skipped otherwise, so a parser failure
 * can never let a bad commit message through by crashing.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { COMMIT_TYPES, CONVENTIONAL_COMMIT_RE } from "./commits.ts";
import { hasRiskTrailer, missingDescriptionSections } from "./description.ts";

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
}

function expandTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return path;
}

/**
 * Tokenize a shell command into segments split on unquoted `;`, `&&`,
 * `||`, `|`, `&`, `|&`, parentheses and newlines. Single/double quotes and
 * backslash escapes are honoured, `#` comments run to end of line,
 * backslash-newline is a line continuation, redirection operators become
 * standalone tokens, and heredoc bodies (after `<<DELIM`) are skipped so
 * `git commit` text inside them is never mistaken for a command.
 * Unterminated quotes consume the rest of the input as one token.
 */
function tokenizeShell(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let token: string[] | null = null;
  const heredocs: Heredoc[] = [];

  const flushToken = (): void => {
    if (token !== null) {
      tokens.push(token.join(""));
      token = null;
    }
  };
  const flushSegment = (): void => {
    flushToken();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };
  const startToken = (): void => {
    if (token === null) token = [];
  };
  const pushChar = (c: string): void => {
    if (token === null) token = [];
    token.push(c);
  };

  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i] as string;

    if (ch === "'") {
      startToken();
      i += 1;
      while (i < n && command[i] !== "'") {
        pushChar(command[i] as string);
        i += 1;
      }
      if (i < n) i += 1; // closing quote
      continue;
    }
    if (ch === '"') {
      startToken();
      i += 1;
      while (i < n && command[i] !== '"') {
        const c = command[i] as string;
        if (
          c === "\\" &&
          i + 1 < n &&
          ["$", "`", '"', "\\", "\n"].includes(command[i + 1] as string)
        ) {
          if (command[i + 1] !== "\n") pushChar(command[i + 1] as string);
          i += 2;
          continue;
        }
        pushChar(c);
        i += 1;
      }
      if (i < n) i += 1;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < n && command[i + 1] === "\n") {
        i += 2; // line continuation
        continue;
      }
      startToken();
      if (i + 1 < n) {
        pushChar(command[i + 1] as string);
        i += 2;
      } else {
        pushChar("\\");
        i += 1;
      }
      continue;
    }
    if (ch === "#" && token === null) {
      // Comment to end of line (the newline itself is handled next round).
      while (i < n && command[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "\n") {
      flushSegment();
      i += 1;
      // Skip heredoc bodies queued on the line that just ended.
      while (heredocs.length > 0 && i < n) {
        const heredoc = heredocs[0] as Heredoc;
        let matched = false;
        while (i < n) {
          const end = command.indexOf("\n", i);
          const lineEnd = end === -1 ? n : end;
          let line = command.slice(i, lineEnd);
          if (heredoc.stripTabs) line = line.replace(/^\t+/, "");
          if (line.replace(/\r$/, "") === heredoc.delimiter) {
            matched = true;
            i = end === -1 ? n : end + 1;
            break;
          }
          i = end === -1 ? n : end + 1;
        }
        heredocs.shift();
        if (!matched) break;
      }
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushToken();
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      flushSegment();
      if (
        i + 1 < n &&
        ((ch === "&" && command[i + 1] === "&") ||
          (ch === "|" && command[i + 1] === "|") ||
          (ch === "|" && command[i + 1] === "&") ||
          (ch === ";" && command[i + 1] === ";"))
      ) {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === ">" || ch === "<") {
      flushToken();
      let op = ch;
      i += 1;
      if (command[i] === ch) {
        op += ch;
        i += 1;
        if (ch === "<" && command[i] === "<") {
          op += "<";
          i += 1;
        }
      } else if (ch === ">" && command[i] === "|") {
        op += "|";
        i += 1;
      }
      if (ch === "<" && op.startsWith("<<") && !op.startsWith("<<<")) {
        const stripTabs = command[i] === "-";
        if (stripTabs) {
          op += "-";
          i += 1;
        }
        tokens.push(op);
        while (i < n && (command[i] === " " || command[i] === "\t")) i += 1;
        // Parse the delimiter word (quotes removed, as the shell does).
        const parts: string[] = [];
        while (i < n) {
          const c = command[i] as string;
          if (c === "'" || c === '"') {
            i += 1;
            while (i < n && command[i] !== c) {
              parts.push(command[i] as string);
              i += 1;
            }
            if (i < n) i += 1;
            continue;
          }
          if (c === "\\" && i + 1 < n) {
            parts.push(command[i + 1] as string);
            i += 2;
            continue;
          }
          if (/\s/.test(c) || ";|&<>()".includes(c)) break;
          parts.push(c);
          i += 1;
        }
        const delimiter = parts.join("");
        if (delimiter) {
          tokens.push(delimiter);
          heredocs.push({ delimiter, stripTabs });
        }
        continue;
      }
      tokens.push(op);
      continue;
    }

    startToken();
    pushChar(ch);
    i += 1;
  }
  flushSegment();
  return segments;
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const REDIRECT_OP_RE = /^\d*(?:>>?|<<<?|<>|>\||<&\d*|>&\d*)$/;
const COMMAND_PREFIXES = new Set([
  "command",
  "exec",
  "env",
  "sudo",
  "doas",
  "time",
  "nice",
  "nohup",
  "xargs",
]);

/**
 * Index of the actual command word in a segment, skipping leading env
 * assignments, `command`/`exec`/`env`-style prefixes, `!`, and leading
 * redirections (`2>err git ...`).
 */
function commandIndex(tokens: readonly string[]): number {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx] as string;
    if (ENV_ASSIGNMENT_RE.test(tok) || tok === "!") {
      idx += 1;
      continue;
    }
    if (COMMAND_PREFIXES.has(tok)) {
      idx += 1;
      continue;
    }
    if (REDIRECT_OP_RE.test(tok) && idx + 1 < tokens.length) {
      idx += 2;
      continue;
    }
    break;
  }
  return idx;
}

function isGitToken(token: string): boolean {
  return token === "git" || token.endsWith("/git");
}

/** Git global options that consume the following token as their value. */
const GLOBAL_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

interface ParsedGit {
  subcommand: string | null;
  rest: string[];
  dir: string | null;
}

/** Split leading git global options from the subcommand and its arguments. */
function parseGitGlobalOptions(tokens: readonly string[]): ParsedGit {
  let dir: string | null = null;
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx] as string;
    if (tok === "--") break;
    if (tok === "-C") {
      dir = tokens[idx + 1] ?? null;
      idx += 2;
      continue;
    }
    if (tok.startsWith("-C") && tok.length > 2) {
      dir = tok.slice(2).replace(/^=/, "");
      idx += 1;
      continue;
    }
    if (tok === "-c") {
      idx += 2;
      continue;
    }
    if (tok.startsWith("-c") && tok.length > 2) {
      idx += 1;
      continue;
    }
    if (GLOBAL_VALUE_OPTIONS.has(tok)) {
      idx += 2;
      continue;
    }
    if (tok.startsWith("--") && tok.includes("=")) {
      idx += 1;
      continue;
    }
    if (tok.startsWith("-") && tok !== "-") {
      // Boolean-ish global option (possibly a cluster such as -p).
      idx += 1;
      continue;
    }
    break;
  }
  const subcommand = idx < tokens.length ? (tokens[idx] as string) : null;
  return { subcommand, rest: tokens.slice(idx + 1), dir };
}

/** Long commit options that consume the following token as their value. */
const COMMIT_VALUE_OPTIONS = new Set([
  "--author",
  "--date",
  "--cleanup",
  "--template",
  "--trailer",
  "--pathspec-from-file",
  "--reuse-message",
  "--reedit-message",
]);

function quoteList(values: readonly string[]): string {
  const quoted = values.map((value) => `"${value}"`);
  return quoted.length === 2 ? `${quoted[0]} and ${quoted[1]}` : quoted.join(", ");
}

interface CommitInvocation {
  messages: string[];
  files: string[];
  trailers: string[];
  amend: boolean;
  noEdit: boolean;
  hasReuseMessage: boolean;
  missingValues: string[];
}

function parseCommitArgs(args: readonly string[]): CommitInvocation {
  const invocation: CommitInvocation = {
    messages: [],
    files: [],
    trailers: [],
    amend: false,
    noEdit: false,
    hasReuseMessage: false,
    missingValues: [],
  };
  let i = 0;
  const nextValue = (flag: string): string | null => {
    const value = i + 1 < args.length ? (args[i + 1] as string) : undefined;
    // A following redirection operator is not a value.
    if (value === undefined || REDIRECT_OP_RE.test(value)) {
      invocation.missingValues.push(flag);
      return null;
    }
    i += 1;
    return value;
  };

  while (i < args.length) {
    const tok = args[i] as string;
    if (tok === "--") break; // rest are pathspecs
    if (REDIRECT_OP_RE.test(tok)) {
      i += 2; // operator + target
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq === -1 ? tok : tok.slice(0, eq);
      const inline = eq === -1 ? null : tok.slice(eq + 1);
      if (name === "--message") {
        const value = inline ?? nextValue("--message");
        if (value !== null) invocation.messages.push(value);
      } else if (name === "--file") {
        const value = inline ?? nextValue("--file");
        if (value !== null) invocation.files.push(value);
      } else if (name === "--trailer") {
        const value = inline ?? nextValue("--trailer");
        if (value !== null) invocation.trailers.push(value);
      } else if (name === "--amend") {
        invocation.amend = true;
      } else if (name === "--no-edit") {
        invocation.noEdit = true;
      } else if (name === "--reuse-message" || name === "--reedit-message") {
        invocation.hasReuseMessage = true;
        if (inline === null) nextValue(name);
      } else if (COMMIT_VALUE_OPTIONS.has(name)) {
        if (inline === null) nextValue(name);
      }
      i += 1;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      const cluster = tok.slice(1);
      for (let j = 0; j < cluster.length; j += 1) {
        const flag = cluster[j] as string;
        if (flag === "m" || flag === "F" || flag === "C" || flag === "c" || flag === "t") {
          let rest = cluster.slice(j + 1);
          if (rest.startsWith("=")) rest = rest.slice(1);
          let value: string | null = null;
          if (rest.length > 0) {
            value = rest;
          } else {
            value = nextValue(`-${flag}`);
          }
          if (flag === "m") {
            if (value !== null) invocation.messages.push(value);
          } else if (flag === "F") {
            if (value !== null) invocation.files.push(value);
          } else if (flag === "C" || flag === "c") {
            invocation.hasReuseMessage = true;
          }
          break; // value-taking flag ends the cluster
        }
        if (flag === "S") {
          break; // optional attached key id consumes the rest of the cluster
        }
        if (flag === "e") {
          // explicit edit request; a message is still required below
        }
        // boolean flags (a, q, v, n, s, i, o, u, ...): keep scanning cluster
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return invocation;
}

function validateMessage(message: string, label: string): string[] {
  const violations: string[] = [];
  const subject = (message.split(/\r?\n/, 1)[0] ?? "").trim();
  if (!CONVENTIONAL_COMMIT_RE.test(subject)) {
    violations.push(
      `${label}: commit subject ${JSON.stringify(subject)} is not a conventional commit (expected type[(scope)][!]: description with type ${COMMIT_TYPES.join("|")})`,
    );
  }
  const missing = missingDescriptionSections(message);
  if (missing.length > 0) {
    violations.push(
      `${label}: commit message is missing the ${quoteList(missing)} sections; every commit description must include both the "What and why" and "How it was tested" sections`,
    );
  }
  if (!hasRiskTrailer(message)) {
    violations.push(
      `${label}: commit message is missing a Risk trailer; add a trailer line such as "Risk: none" or "Risk: medium" at the end of the commit message`,
    );
  }
  return violations;
}

/** Read the HEAD commit message in `cwd` for `--amend --no-edit` validation. */
function readHeadMessage(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["-C", cwd, "log", "-1", "--format=%B"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function validateInvocation(
  invocation: CommitInvocation,
  effectiveCwd: string,
  label: string,
): string[] {
  const violations: string[] = [];

  for (const flag of invocation.missingValues) {
    violations.push(
      `${label}: option ${flag} is missing its value; pass the commit message with -m or -F so it can be verified`,
    );
  }

  const parts: string[] = [...invocation.messages];
  let hasMessageSource = invocation.messages.length > 0;
  let unverifiable = invocation.missingValues.length > 0;

  for (const file of invocation.files) {
    hasMessageSource = true;
    if (file === "-") {
      unverifiable = true;
      violations.push(
        `${label}: -F - reads the commit message from stdin, which cannot be verified; pass the message with -m or -F <path> containing both the "What and why" and "How it was tested" sections`,
      );
      continue;
    }
    const resolved = isAbsolute(expandTilde(file))
      ? expandTilde(file)
      : resolve(effectiveCwd, expandTilde(file));
    try {
      parts.push(readFileSync(resolved, "utf8"));
    } catch {
      unverifiable = true;
      violations.push(
        `${label}: cannot read commit message file "${file}" (resolved to "${resolved}"); pass a readable -F <path> or the message with -m containing both the "What and why" and "How it was tested" sections`,
      );
    }
  }

  // An unverifiable source already blocks on its own; do not pile a generic
  // missing-sections violation on top of it.
  if (unverifiable) return violations;

  if (!hasMessageSource) {
    if (invocation.amend && invocation.noEdit && !invocation.missingValues.length) {
      const head = readHeadMessage(effectiveCwd);
      if (head === null) {
        violations.push(
          `${label}: cannot read the HEAD commit message to verify this --amend --no-edit commit; pass the message with -m (or -F <path>)`,
        );
        return violations;
      }
      const message = invocation.trailers.length
        ? `${head}\n\n${invocation.trailers.join("\n")}`
        : head;
      return [...violations, ...validateMessage(message, label)];
    }
    violations.push(
      `${label}: no determinable commit message (the commit would open an editor or reuse an existing message); ` +
        `pass the message with -m (or -F <path>) containing both the "What and why" and "How it was tested" sections`,
    );
    return violations;
  }

  if (invocation.missingValues.length > 0) return violations;

  const message = invocation.trailers.length
    ? `${parts.join("\n\n")}\n\n${invocation.trailers.join("\n")}`
    : parts.join("\n\n");
  return [...violations, ...validateMessage(message, label)];
}

const NESTED_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

function collectViolations(
  command: string,
  cwd: string,
  startIndex = 0,
): { violations: string[]; commitIndex: number } {
  const segments = tokenizeShell(command);
  const violations: string[] = [];
  let effectiveCwd = cwd;
  let commitIndex = startIndex;

  for (const tokens of segments) {
    const start = commandIndex(tokens);
    const head = tokens[start];
    if (head === undefined) continue;

    // Nested shells (`bash -c '...'`, `eval ...`) run their argument as a
    // fresh command string; recurse so commits there are guarded too.
    const headBase = head.slice(head.lastIndexOf("/") + 1);
    if (head === "eval" || NESTED_SHELLS.has(headBase)) {
      let nestedCommand: string | undefined;
      if (head === "eval") {
        nestedCommand = tokens[start + 1];
      } else {
        for (let k = start + 1; k < tokens.length; k += 1) {
          const tok = tokens[k] as string;
          if (tok === "-c" || (/^-[a-z]*c$/.test(tok) && !tok.startsWith("--"))) {
            nestedCommand = tokens[k + 1];
            break;
          }
          if (!tok.startsWith("-")) break;
        }
      }
      if (typeof nestedCommand === "string" && nestedCommand.length > 0) {
        const nested = collectViolations(nestedCommand, effectiveCwd, commitIndex);
        violations.push(...nested.violations);
        commitIndex = nested.commitIndex;
      }
      continue;
    }

    if (!isGitToken(head)) {
      if (head === "cd") {
        let dirArg: string | undefined;
        for (let k = start + 1; k < tokens.length; k += 1) {
          const tok = tokens[k] as string;
          if (tok === "-L" || tok === "-P" || tok === "-e" || tok === "@P") continue;
          dirArg = tok;
          break;
        }
        if (dirArg && dirArg !== "-") {
          const target = expandTilde(dirArg);
          effectiveCwd = isAbsolute(target) ? target : resolve(effectiveCwd, target);
        }
      }
      continue;
    }

    const parsed = parseGitGlobalOptions(tokens.slice(start + 1));
    if (parsed.subcommand !== "commit") continue;

    commitIndex += 1;
    const label = `git commit invocation ${commitIndex}`;
    let invocationCwd = effectiveCwd;
    if (parsed.dir) {
      const target = expandTilde(parsed.dir);
      invocationCwd = isAbsolute(target) ? target : resolve(effectiveCwd, target);
    }
    const invocation = parseCommitArgs(parsed.rest);
    violations.push(...validateInvocation(invocation, invocationCwd, label));
  }
  return { violations, commitIndex };
}

/**
 * Validation problems for every `git commit` invocation in `command`,
 * resolved against `cwd`. Empty when there is no commit or every commit
 * message carries both required sections. Never throws.
 */
export function commitGuardViolations(command: string, cwd: string): string[] {
  try {
    if (typeof command !== "string" || command.trim().length === 0) return [];
    const safeCwd = typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
    return collectViolations(command, safeCwd).violations;
  } catch {
    // Never let a crash bypass a bad message: if the raw text looks like a
    // commit, block; otherwise there is nothing commit-shaped to guard.
    try {
      if (typeof command === "string" && /\bgit\b[^\n;|&]*\bcommit\b/.test(command)) {
        return [
          "git commit invocation 1: could not verify the commit message in this command; " +
            'pass the message with -m containing both the "What and why" and "How it was tested" sections',
        ];
      }
    } catch {
      return [];
    }
    return [];
  }
}

/** Single block reason joining all violations, or `null` when allowed. */
export function commitGuardBlockReason(command: string, cwd: string): string | null {
  const violations = commitGuardViolations(command, cwd);
  if (violations.length === 0) return null;
  return [
    'Blocked by the commit description guard: every commit description must include both the "What and why" and "How it was tested" sections.',
    ...violations.map((violation) => `- ${violation}`),
  ].join("\n");
}
