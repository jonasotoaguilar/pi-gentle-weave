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
 * subject, both the `What and why` and `How it was tested` sections, and a
 * `Risk:` trailer; `--amend --no-edit` without a new message validates the
 * reused HEAD commit message instead of bypassing the guard.
 *
 * The same tokenization also guards single-PR creation: every
 * `gh pr create` in a bash command must carry a conventional title via
 * `--title`/`-t` (see {@link prCreateTitleViolations}); `pr_publish`
 * publishing is unaffected because it never goes through bash.
 *
 * This module never throws: malformed input is blocked conservatively
 * when it looks like a commit, and skipped otherwise, so a parser failure
 * can never let a bad commit message through by crashing.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { CONVENTIONAL_COMMIT_RE, CONVENTIONAL_SUBJECT_FORMAT } from "./commits.ts";
import {
  hasRiskTrailer,
  missingDescriptionSections,
  wrappedParagraphSections,
} from "./description.ts";

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
  /** File descriptor the heredoc feeds (0 when no descriptor number is given). */
  fd: number;
  /** Whether the delimiter was quoted or escaped, disabling shell expansion. */
  quoted: boolean;
  /** Body lines captured for the heredoc (empty until the body is read). */
  body: string;
}

interface ShellSegment {
  tokens: string[];
  heredocs: Heredoc[];
  /** Heredoc that feeds descriptor 0 in this segment after redirection order. */
  stdinHeredoc: Heredoc | null;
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
function tokenizeShell(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let tokens: string[] = [];
  let token: string[] | null = null;
  let tokenPlain = false;
  const heredocs: Heredoc[] = [];
  let segmentHeredocs: Heredoc[] = [];
  let segmentStdinHeredoc: Heredoc | null = null;

  const flushToken = (): void => {
    if (token !== null) {
      tokens.push(token.join(""));
      token = null;
      tokenPlain = false;
    }
  };
  const flushSegment = (): void => {
    flushToken();
    if (tokens.length > 0)
      segments.push({ tokens, heredocs: segmentHeredocs, stdinHeredoc: segmentStdinHeredoc });
    tokens = [];
    segmentHeredocs = [];
    segmentStdinHeredoc = null;
  };
  const startToken = (): void => {
    if (token === null) {
      token = [];
      tokenPlain = true;
    }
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
      tokenPlain = false;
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
      tokenPlain = false;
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
      tokenPlain = false;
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
      // Read heredoc bodies queued on the line that just ended. Each body stays on
      // its heredoc so a `-F -` commit message fed by a quoted heredoc can be
      // validated like `-m` / `-F <path>`.
      while (heredocs.length > 0 && i < n) {
        const heredoc = heredocs[0] as Heredoc;
        let matched = false;
        const collected: string[] = [];
        while (i < n) {
          const end = command.indexOf("\n", i);
          const lineEnd = end === -1 ? n : end;
          let line = command.slice(i, lineEnd);
          if (heredoc.stripTabs) line = line.replace(/^\t+/g, "");
          if (line.replace(/\r$/, "") === heredoc.delimiter) {
            matched = true;
            i = end === -1 ? n : end + 1;
            break;
          }
          collected.push(line);
          i = end === -1 ? n : end + 1;
        }
        heredoc.body = collected.length > 0 ? `${collected.join("\n")}\n` : "";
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
      const descriptorToken = token === null ? null : (token as string[]).join("");
      const descriptor =
        tokenPlain && descriptorToken !== null && /^\d+$/.test(descriptorToken)
          ? Number(descriptorToken)
          : null;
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
        let quoted = false;
        while (i < n) {
          const c = command[i] as string;
          if (c === "'" || c === '"') {
            quoted = true;
            i += 1;
            while (i < n && command[i] !== c) {
              parts.push(command[i] as string);
              i += 1;
            }
            if (i < n) i += 1;
            continue;
          }
          if (c === "\\" && i + 1 < n) {
            quoted = true;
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
          const heredoc: Heredoc = { delimiter, stripTabs, fd: descriptor ?? 0, quoted, body: "" };
          heredocs.push(heredoc);
          segmentHeredocs.push(heredoc);
          if (heredoc.fd === 0) segmentStdinHeredoc = heredoc;
        }
        continue;
      }
      if (ch === "<" && (descriptor === null || descriptor === 0)) {
        // A later input redirection (`<`, `<<<`, `<>`, `<&`) replaces descriptor 0.
        segmentStdinHeredoc = null;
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
  "nice",
  "nohup",
  "xargs",
]);

/** Shell keywords that may precede a command inside a construct. */
const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "{",
  "}",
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
    if (ENV_ASSIGNMENT_RE.test(tok) || tok === "!" || SHELL_KEYWORDS.has(tok)) {
      idx += 1;
      continue;
    }
    if (tok === "time") {
      // `time` takes options (`-p`, `-v`, `--`, ...) before the command word:
      // consume it plus every leading `-` option token so `time -p gh ...`
      // still resolves to `gh` (also inside shell keyword branches, S3/S8).
      idx += 1;
      while (idx < tokens.length && (tokens[idx] as string).startsWith("-")) idx += 1;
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

/**
 * Final commit format reference appended to every commit-guard block reason.
 * The subject description (after `: `) is distinct from the body sections.
 */
export const FINAL_COMMIT_FORMAT =
  `pass the message with -m, -F <path>, or -F - with a quoted heredoc (<<'EOF' ... EOF); ` +
  `subject ${CONVENTIONAL_SUBJECT_FORMAT}; ` +
  `body sections "What and why:" and "How it was tested:" with non-empty content under each heading, ` +
  `each paragraph on one line (no hard-wrapped prose lines); ` +
  `trailing "Risk:" line in the final paragraph, preceded by a blank line (e.g. "Risk: none")`;

const VERIFY_HINT =
  'pass the message with -m, -F <path>, or -F - with a heredoc (<<\'EOF\' ... EOF) with a conventional subject, "What and why:" and "How it was tested:" body sections, and a trailing "Risk:" line';

function validateMessage(message: string, label: string): string[] {
  const violations: string[] = [];
  const subject = (message.split(/\r?\n/, 1)[0] ?? "").trim();
  if (!CONVENTIONAL_COMMIT_RE.test(subject)) {
    violations.push(
      `${label}: subject ${JSON.stringify(subject)} is not a conventional subject (expected ${CONVENTIONAL_SUBJECT_FORMAT})`,
    );
  }
  const missing = missingDescriptionSections(message);
  if (missing.length > 0) {
    violations.push(
      `${label}: body is missing the ${quoteList(missing)} body section${missing.length > 1 ? "s" : ""}; add the "What and why:" and "How it was tested:" body sections, each with non-empty content under its heading`,
    );
  }
  if (!hasRiskTrailer(message)) {
    violations.push(
      `${label}: body is missing a Risk trailer; add a trailing "Risk:" line in the final paragraph, preceded by a blank line (e.g. "Risk: none")`,
    );
  }
  const wrapped = wrappedParagraphSections(message);
  if (wrapped.length > 0) {
    violations.push(
      `${label}: body section${wrapped.length > 1 ? "s" : ""} ${quoteList(wrapped)} hard-wrap prose across lines; write each paragraph as one line so the PR body renders at full width`,
    );
  }
  return violations;
}

/**
 * Read the HEAD commit message in `cwd` for `--amend --no-edit` validation.
 *
 * The synchronous read is bounded at 5 s; a timeout or any other failure yields `null`, which
 * the caller treats as unverifiable rather than as an empty message.
 */
function readHeadMessage(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["-C", cwd, "log", "-1", "--format=%B"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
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
  stdin: Heredoc | null = null,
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
      if (stdin !== null && stdin.body.trim() !== "") {
        if (!stdin.quoted && /[$`\\]/.test(stdin.body)) {
          unverifiable = true;
          violations.push(
            `${label}: -F - uses an unquoted heredoc delimiter, so the shell can expand its body before git reads it; quote the delimiter (git commit -F - <<'EOF' ... EOF) or use -m / -F <path>`,
          );
          continue;
        }
        parts.push(stdin.body);
        continue;
      }
      unverifiable = true;
      violations.push(
        `${label}: -F - reads the commit message from stdin without a heredoc the guard can read; pass the message in a quoted heredoc on the same command (git commit -F - <<'EOF' ... EOF) or use -m / -F <path>`,
      );
      continue;
    }
    const resolved = isAbsolute(expandTilde(file))
      ? expandTilde(file)
      : resolve(effectiveCwd, expandTilde(file));
    try {
      parts.push(readFileSync(resolved, "utf8"));
    } catch (error) {
      unverifiable = true;
      const code =
        error !== null && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code ?? "unreadable")
          : "unreadable";
      violations.push(
        `${label}: cannot read commit message file "${file}" (resolved to "${resolved}"): ${code} (the file is checked before the command runs; create it first or ${VERIFY_HINT})`,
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
          `${label}: cannot read the HEAD commit message to verify this --amend --no-edit commit; ${VERIFY_HINT}`,
        );
        return violations;
      }
      const message = invocation.trailers.length
        ? `${head}\n\n${invocation.trailers.join("\n")}`
        : head;
      return [...violations, ...validateMessage(message, label)];
    }
    violations.push(
      `${label}: no determinable commit message (the commit would open an editor or reuse an existing message); ${VERIFY_HINT}`,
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

function isGhToken(token: string): boolean {
  return token === "gh" || token.endsWith("/gh");
}

/** `gh` global options that consume the following token as their value. */
const GH_VALUE_OPTIONS = new Set(["--repo", "-R", "--hostname", "--config-dir", "--cache-dir"]);

/** `gh pr create` long options that consume the following token as their value. */
const PR_CREATE_VALUE_OPTIONS = new Set([
  "--assignee",
  "--base",
  "--body",
  "--body-file",
  "--head",
  "--label",
  "--milestone",
  "--project",
  "--reviewer",
  "--team-reviewer",
  "--template",
]);

const PR_CREATE_VALUE_SHORTS = new Set(["a", "B", "b", "F", "H", "l", "m", "p", "r", "T"]);

interface PrCreateInvocation {
  titles: string[];
  hasFill: boolean;
  hasHelp: boolean;
  missingTitleValue: boolean;
}

function parsePrCreateArgs(args: readonly string[]): PrCreateInvocation {
  const invocation: PrCreateInvocation = {
    titles: [],
    hasFill: false,
    hasHelp: false,
    missingTitleValue: false,
  };
  let i = 0;
  const nextValue = (): string | null => {
    const value = i + 1 < args.length ? (args[i + 1] as string) : undefined;
    if (value === undefined || REDIRECT_OP_RE.test(value)) return null;
    i += 1;
    return value;
  };
  while (i < args.length) {
    const tok = args[i] as string;
    if (tok === "--") break;
    if (REDIRECT_OP_RE.test(tok)) {
      i += 2;
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = eq === -1 ? tok : tok.slice(0, eq);
      const inline = eq === -1 ? null : tok.slice(eq + 1);
      if (name === "--title") {
        const value = inline ?? nextValue();
        if (value === null) invocation.missingTitleValue = true;
        else invocation.titles.push(value);
      } else if (name === "--help") {
        // Only plain `--help` or `--help=true` count as help; `--help=false` does not.
        if (inline === null || inline === "true") invocation.hasHelp = true;
      } else if (name === "--fill" || name === "--fill-first" || name === "--fill-verbose") {
        invocation.hasFill = true;
      } else if (PR_CREATE_VALUE_OPTIONS.has(name)) {
        if (inline === null) nextValue();
      }
      i += 1;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      const cluster = tok.slice(1);
      for (let j = 0; j < cluster.length; j += 1) {
        const flag = cluster[j] as string;
        if (flag === "h") {
          invocation.hasHelp = true;
          continue;
        }
        if (flag === "t") {
          let rest = cluster.slice(j + 1);
          if (rest.startsWith("=")) rest = rest.slice(1);
          const value = rest.length > 0 ? rest : nextValue();
          if (value === null) invocation.missingTitleValue = true;
          else invocation.titles.push(value);
          break;
        }
        if (PR_CREATE_VALUE_SHORTS.has(flag)) {
          if (cluster.slice(j + 1).length === 0) nextValue();
          break;
        }
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return invocation;
}

/** Index just past `pr create` when the `gh` args invoke it, else -1. */
function prCreateArgsIndex(args: readonly string[]): number {
  let idx = 0;
  const skipGlobals = (): void => {
    while (idx < args.length) {
      const tok = args[idx] as string;
      if (!tok.startsWith("-")) break;
      if (tok.includes("=")) idx += 1;
      else if (GH_VALUE_OPTIONS.has(tok)) idx += 2;
      else idx += 1;
    }
  };
  skipGlobals();
  if (args[idx] !== "pr") return -1;
  idx += 1;
  skipGlobals();
  if (args[idx] !== "create") return -1;
  return idx + 1;
}

function validatePrCreate(invocation: PrCreateInvocation, label: string): string[] {
  // Help/info invocations create nothing, so they need no title.
  if (invocation.hasHelp) return [];
  const violations: string[] = [];
  if (invocation.missingTitleValue) {
    violations.push(
      `${label}: --title/-t is missing its value; pass a conventional title (expected ${CONVENTIONAL_SUBJECT_FORMAT})`,
    );
  }
  if (invocation.titles.length === 0) {
    if (!invocation.missingTitleValue) {
      violations.push(
        `${label}: missing a conventional title via --title/-t${invocation.hasFill ? " (--fill cannot be verified: it derives the title from commits)" : ""} (expected ${CONVENTIONAL_SUBJECT_FORMAT})`,
      );
    }
  } else {
    for (const title of invocation.titles) {
      // Trim first so a whitespace-only description (`fix:  `) is rejected.
      if (!CONVENTIONAL_COMMIT_RE.test(title.trim())) {
        violations.push(
          `${label}: title ${JSON.stringify(title)} is not a conventional title (expected ${CONVENTIONAL_SUBJECT_FORMAT})`,
        );
      }
    }
  }
  return violations;
}

interface CollectedViolations {
  violations: string[];
  prViolations: string[];
  commitIndex: number;
  prIndex: number;
}

function collectViolations(
  command: string,
  cwd: string,
  startIndex = 0,
  startPrIndex = 0,
): CollectedViolations {
  const segments = tokenizeShell(command);
  const violations: string[] = [];
  const prViolations: string[] = [];
  let effectiveCwd = cwd;
  let commitIndex = startIndex;
  let prIndex = startPrIndex;

  for (const segment of segments) {
    const tokens = segment.tokens;
    const start = commandIndex(tokens);
    const head = tokens[start];
    if (head === undefined) continue;

    // Nested shells (`bash -c '...'`, `eval ...`) run their argument as a
    // fresh command string; recurse so commits there are guarded too.
    const headBase = head.slice(head.lastIndexOf("/") + 1);
    if (head === "eval" || NESTED_SHELLS.has(headBase)) {
      let nestedCommand: string | undefined;
      if (head === "eval") {
        // `eval` concatenates its arguments with single spaces, then parses the
        // resulting string, so join the already-parsed token values
        // verbatim; re-quoting would change the command Bash actually runs.
        // Bash `eval` also consumes a leading `--` option terminator, so
        // drop a single leading `--` before building the nested command.
        const rest = tokens.slice(start + 1);
        if (rest[0] === "--") rest.shift();
        nestedCommand = rest.join(" ") || undefined;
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
        const nested = collectViolations(nestedCommand, effectiveCwd, commitIndex, prIndex);
        violations.push(...nested.violations);
        prViolations.push(...nested.prViolations);
        commitIndex = nested.commitIndex;
        prIndex = nested.prIndex;
      }
      continue;
    }

    if (isGhToken(head)) {
      const args = tokens.slice(start + 1);
      const createIdx = prCreateArgsIndex(args);
      if (createIdx === -1) continue;
      prIndex += 1;
      const label = `gh pr create invocation ${prIndex}`;
      prViolations.push(...validatePrCreate(parsePrCreateArgs(args.slice(createIdx)), label));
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
    const stdin = segment.stdinHeredoc;
    violations.push(...validateInvocation(invocation, invocationCwd, label, stdin));
  }
  return { violations, prViolations, commitIndex, prIndex };
}

function safeCwdOf(cwd: string): string {
  return typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
}

/**
 * Validation problems for every `git commit` invocation in `command`,
 * resolved against `cwd`. Empty when every commit message conforms:
 * conventional subject, both body sections, and a `Risk:` trailer.
 * Never throws.
 */
export function commitGuardViolations(command: string, cwd: string): string[] {
  try {
    if (typeof command !== "string" || command.trim().length === 0) return [];
    return collectViolations(command, safeCwdOf(cwd)).violations;
  } catch {
    // Never let a crash bypass a bad message: if the raw text looks like a
    // commit, block; otherwise there is nothing commit-shaped to guard.
    try {
      if (typeof command === "string" && /\bgit\b[^\n;|&]*\bcommit\b/.test(command)) {
        return [
          "git commit invocation 1: could not verify the commit message in this command; " +
            VERIFY_HINT,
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
    "Blocked by the commit guard: fix every violation below; a commit passes only when its subject, body sections and Risk trailer all conform.",
    ...violations.map((violation) => `- ${violation}`),
    `Final commit format: ${FINAL_COMMIT_FORMAT}.`,
  ].join("\n");
}

/**
 * Validation problems for every `gh pr create` invocation in `command`.
 * Every invocation must carry a conventional title via `--title`/`-t`;
 * `--fill` cannot be verified and so counts as a missing title. Never throws.
 */
export function prCreateTitleViolations(command: string, cwd: string): string[] {
  try {
    if (typeof command !== "string" || command.trim().length === 0) return [];
    return collectViolations(command, safeCwdOf(cwd)).prViolations;
  } catch {
    try {
      if (typeof command === "string" && /\bgh\b[^\n;|&]*\bpr\b[^\n;|&]*\bcreate\b/.test(command)) {
        return [
          "gh pr create invocation 1: could not verify a conventional title in this command; " +
            `pass it with --title/-t (expected ${CONVENTIONAL_SUBJECT_FORMAT})`,
        ];
      }
    } catch {
      return [];
    }
    return [];
  }
}

/** Single block reason for `gh pr create` title violations, or `null` when allowed. */
export function prCreateTitleBlockReason(command: string, cwd: string): string | null {
  const violations = prCreateTitleViolations(command, cwd);
  if (violations.length === 0) return null;
  return [
    "Blocked by the gh pr create title guard: every `gh pr create` must carry a conventional title via --title/-t.",
    ...violations.map((violation) => `- ${violation}`),
    `Title format: ${CONVENTIONAL_SUBJECT_FORMAT}.`,
  ].join("\n");
}

/** Combined block reason for both bash guards, or `null` when allowed. */
export function bashGuardBlockReason(command: string, cwd: string): string | null {
  const reasons = [
    commitGuardBlockReason(command, cwd),
    prCreateTitleBlockReason(command, cwd),
  ].filter((reason): reason is string => reason !== null);
  return reasons.length > 0 ? reasons.join("\n") : null;
}
