/**
 * Heuristic bash write analyzer for the primary-checkout guard.
 *
 * It answers one bounded question: which files does this shell command provably write? It is a
 * conservative lexical analyzer, not a shell: it understands quoting, escapes, redirections,
 * pipelines, chains, groups, command substitution, `cd` tracking, simple variables, heredocs,
 * common file-writing utilities, mutating git commands and literal writes in inline Python/Node
 * code. Anything it cannot resolve statically is left alone, so read-only commands, unknown
 * plugins/CLIs and downloads are never blocked; only writes it can point at are reported.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

type Part =
  | { kind: "lit"; text: string }
  | { kind: "var"; name: string }
  | { kind: "cmdsub"; source: string }
  | { kind: "dynamic" };

interface Word {
  parts: Part[];
}

interface RedirectToken {
  kind: "redir";
  op: string;
  target?: Word;
  heredocDelimiter?: string;
  heredocStripTabs?: boolean;
  heredocBody?: string;
}

type Token = { kind: "word"; word: Word } | { kind: "op"; op: string } | RedirectToken;

interface EvalState {
  cwd: string | null;
  env: Map<string, string | null>;
}

const OUTPUT_REDIRECTS: ReadonlySet<string> = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);
const HEREDOCS: ReadonlySet<string> = new Set(["<<", "<<-"]);
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const GIT_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "add",
  "commit",
  "merge",
  "pull",
  "rebase",
  "reset",
  "restore",
  "rm",
  "mv",
  "clean",
  "cherry-pick",
  "revert",
  "am",
  "apply",
]);

/** Whether `path` is a shared `odd/tasks` symlink (worktree -> primary checkout). */
function isSharedOddTasks(path: string): boolean {
  if (basename(path) !== "tasks" || basename(dirname(path)) !== "odd") return false;
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function canonicalizeAbsolute(absolute: string): string {
  // A shared `odd/tasks` symlink is matched logically first: realpathing through it
  // would report the primary checkout instead of the worktree the write was
  // addressed through. Only its real `odd/` parent is canonicalized. Every ancestor
  // prefix is checked before any realpath, so an existing file below the link
  // resolves to the addressed worktree exactly like a not-yet-existing one.
  for (let ancestor = absolute; ; ancestor = dirname(ancestor)) {
    if (isSharedOddTasks(ancestor)) {
      const parentReal = realpathSync(dirname(ancestor));
      const rest = relative(ancestor, absolute);
      return rest === ""
        ? join(parentReal, "tasks")
        : join(parentReal, "tasks", ...rest.split(sep));
    }
    if (dirname(ancestor) === ancestor) break;
  }
  const rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length === 0 ? real : join(real, ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.push(basename(current));
      current = parent;
    }
  }
}

const isSpace = (ch: string | undefined): boolean =>
  ch !== undefined && (ch === " " || ch === "\t" || ch === "\r");
const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= "0" && ch <= "9";
const isNameStart = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z_]/.test(ch);
const isNameChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
const isWordDelimiter = (ch: string | undefined): boolean =>
  ch === undefined ||
  /\s/.test(ch) ||
  ch === ";" ||
  ch === "&" ||
  ch === "|" ||
  ch === "(" ||
  ch === ")" ||
  ch === "<" ||
  ch === ">";

interface BalancedResult {
  source: string;
  next: number;
}

/** Read from an opening `(` to its matching `)` while respecting shell quotes. */
function readBalancedParen(command: string, open: number): BalancedResult {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let i = open;
  while (i < command.length) {
    const ch = command[i];
    if (ch === "\\" && !inSingle) {
      i += 2;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { source: command.slice(open + 1, i), next: i + 1 };
    }
    i += 1;
  }
  return { source: command.slice(open + 1), next: command.length };
}

function readDollar(command: string, start: number): { part: Part | null; next: number } {
  const next = command[start + 1];
  if (next === "(") {
    if (command[start + 2] === "(") {
      const balanced = readBalancedParen(command, start + 2);
      const consumed = command[balanced.next] === ")" ? balanced.next + 1 : balanced.next;
      return { part: { kind: "dynamic" }, next: consumed };
    }
    const balanced = readBalancedParen(command, start + 1);
    return { part: { kind: "cmdsub", source: balanced.source }, next: balanced.next };
  }
  if (next === "{") {
    const end = command.indexOf("}", start + 2);
    if (end === -1) return { part: { kind: "dynamic" }, next: command.length };
    const inner = command.slice(start + 2, end);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
      return { part: { kind: "var", name: inner }, next: end + 1 };
    }
    return { part: { kind: "dynamic" }, next: end + 1 };
  }
  if (isNameStart(next)) {
    let end = start + 1;
    while (isNameChar(command[end])) end += 1;
    return { part: { kind: "var", name: command.slice(start + 1, end) }, next: end };
  }
  if (
    isDigit(next) ||
    next === "@" ||
    next === "*" ||
    next === "#" ||
    next === "?" ||
    next === "$"
  ) {
    return { part: { kind: "dynamic" }, next: start + 2 };
  }
  return { part: null, next: start + 1 };
}

function readBacktick(command: string, start: number): { source: string; next: number } {
  let i = start + 1;
  let source = "";
  while (i < command.length) {
    const ch = command[i];
    if (ch === "\\" && command[i + 1] === "`") {
      source += "`";
      i += 2;
      continue;
    }
    if (ch === "`") return { source, next: i + 1 };
    source += ch;
    i += 1;
  }
  return { source, next: command.length };
}

function parseWord(command: string, start: number): { word: Word; next: number } {
  const parts: Part[] = [];
  let lit = "";
  const flush = (): void => {
    if (lit !== "") {
      parts.push({ kind: "lit", text: lit });
      lit = "";
    }
  };
  let i = start;
  while (i < command.length) {
    const ch = command[i] as string;
    if (isWordDelimiter(ch)) break;
    if (ch === "\\") {
      if (command[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (i + 1 < command.length) {
        lit += command[i + 1] as string;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < command.length && command[i] !== "'") {
        lit += command[i] as string;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < command.length && command[i] !== '"') {
        const inner = command[i] as string;
        if (inner === "\\") {
          const escaped = command[i + 1];
          if (escaped === '"' || escaped === "\\" || escaped === "$" || escaped === "`") {
            lit += escaped;
            i += 2;
            continue;
          }
          if (escaped === "\n") {
            i += 2;
            continue;
          }
          lit += inner;
          i += 1;
          continue;
        }
        if (inner === "$") {
          const parsed = readDollar(command, i);
          if (parsed.part !== null) {
            flush();
            parts.push(parsed.part);
            i = parsed.next;
            continue;
          }
        }
        if (inner === "`") {
          const tick = readBacktick(command, i);
          flush();
          parts.push({ kind: "cmdsub", source: tick.source });
          i = tick.next;
          continue;
        }
        lit += inner;
        i += 1;
      }
      if (i < command.length) i += 1;
      continue;
    }
    if (ch === "$") {
      const parsed = readDollar(command, i);
      if (parsed.part !== null) {
        flush();
        parts.push(parsed.part);
        i = parsed.next;
        continue;
      }
    }
    if (ch === "`") {
      const tick = readBacktick(command, i);
      flush();
      parts.push({ kind: "cmdsub", source: tick.source });
      i = tick.next;
      continue;
    }
    lit += ch;
    i += 1;
  }
  flush();
  if (parts.length === 0) parts.push({ kind: "lit", text: "" });
  return { word: { parts }, next: i };
}

function parseRedirectTarget(command: string, start: number): { word?: Word; next: number } {
  let i = start;
  while (isSpace(command[i])) i += 1;
  if (i >= command.length || command[i] === "\n") return { next: i };
  const parsed = parseWord(command, i);
  return { word: parsed.word, next: parsed.next };
}

function lex(command: string): Token[] {
  const tokens: Token[] = [];
  const pending: RedirectToken[] = [];
  let i = 0;
  const pushRedirect = (
    op: string,
    target: Word | undefined,
    heredocDelimiter?: string,
    heredocStripTabs?: boolean,
  ): void => {
    const token: RedirectToken = { kind: "redir", op };
    // Input reads (`<`) name no written file, but their target is retained so path-mention
    // extraction can point at it; fd duplication and heredoc delimiters never name a file.
    if (target !== undefined && !HEREDOCS.has(op) && op !== "<&") {
      token.target = target;
    }
    if (heredocDelimiter !== undefined) {
      token.heredocDelimiter = heredocDelimiter;
      token.heredocStripTabs = heredocStripTabs === true;
      pending.push(token);
    }
    tokens.push(token);
  };
  const delimiterOf = (word: Word | undefined): string => {
    if (word === undefined) return "";
    let text = "";
    for (const part of word.parts) {
      if (part.kind === "lit") text += part.text;
    }
    return text;
  };
  while (i < command.length) {
    const ch = command[i] as string;
    if (isSpace(ch)) {
      i += 1;
      continue;
    }
    if (ch === "\n") {
      tokens.push({ kind: "op", op: "\n" });
      i += 1;
      for (const token of pending) {
        const delimiter = token.heredocDelimiter ?? "";
        const stripTabs = token.heredocStripTabs === true;
        const lines: string[] = [];
        while (i <= command.length) {
          if (i === command.length) {
            lines.push("");
            break;
          }
          const end = command.indexOf("\n", i);
          const lineEnd = end === -1 ? command.length : end;
          const line = command.slice(i, lineEnd);
          i = end === -1 ? command.length : end + 1;
          const compare = stripTabs ? line.replace(/^\t+/, "") : line;
          if (compare === delimiter) break;
          lines.push(line);
          if (end === -1) break;
        }
        token.heredocBody = lines.join("\n");
      }
      pending.length = 0;
      continue;
    }
    if (ch === "#") {
      const before = i === 0 ? "\n" : (command[i - 1] as string);
      if (/\s|[;&|(]/.test(before)) {
        while (i < command.length && command[i] !== "\n") i += 1;
        continue;
      }
    }
    // Process substitution `<(cmd)` / `>(cmd)` is a word argument, not a redirect.
    if ((ch === "<" || ch === ">") && command[i + 1] === "(") {
      const balanced = readBalancedParen(command, i + 1);
      tokens.push({
        kind: "word",
        word: { parts: [{ kind: "cmdsub", source: balanced.source }] },
      });
      i = balanced.next;
      continue;
    }
    let fdPrefix = 0;
    let j = i;
    while (isDigit(command[j])) {
      j += 1;
      fdPrefix += 1;
    }
    const redirectChar = fdPrefix > 0 ? command[j] : ch;
    const redirectPos = fdPrefix > 0 ? j : i;
    if (redirectChar === ">" || redirectChar === "<") {
      let op = redirectChar;
      let pos = redirectPos + 1;
      const nx = command[pos];
      if (redirectChar === ">") {
        if (nx === ">") {
          op = ">>";
          pos += 1;
        } else if (nx === "|") {
          op = ">|";
          pos += 1;
        } else if (nx === "&") {
          op = ">&";
          pos += 1;
        }
      } else if (nx === "<") {
        if (command[pos + 1] === "<") {
          op = "<<<";
          pos += 2;
        } else if (command[pos + 1] === "-") {
          op = "<<-";
          pos += 2;
        } else {
          op = "<<";
          pos += 1;
        }
      } else if (nx === ">") {
        op = "<>";
        pos += 1;
      } else if (nx === "&") {
        op = "<&";
        pos += 1;
      }
      const target = parseRedirectTarget(command, pos);
      if (HEREDOCS.has(op)) {
        pushRedirect(op, undefined, delimiterOf(target.word), op === "<<-");
      } else if (op === "<<<") {
        pushRedirect(op, target.word);
      } else if (op === "<" || op === "<&") {
        pushRedirect(op, target.word);
      } else {
        pushRedirect(op, target.word);
      }
      i = target.next;
      continue;
    }
    if (ch === "&" && command[i + 1] === ">") {
      let op = "&>";
      let pos = i + 2;
      if (command[pos] === ">") {
        op = "&>>";
        pos += 1;
      }
      const target = parseRedirectTarget(command, pos);
      pushRedirect(op, target.word);
      i = target.next;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      tokens.push({ kind: "op", op: "&&" });
      i += 2;
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      tokens.push({ kind: "op", op: "||" });
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") {
      tokens.push({ kind: "op", op: ch });
      i += 1;
      continue;
    }
    const parsed = parseWord(command, i);
    tokens.push({ kind: "word", word: parsed.word });
    i = parsed.next === i ? i + 1 : parsed.next;
  }
  for (const token of pending) token.heredocBody ??= "";
  return tokens;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

interface ExpandedWord {
  text: string;
  dynamic: boolean;
}

interface AnalyzerContext {
  targets: Set<string>;
  mentions?: Set<string>;
  /** Git bases (canonical) whose branch the command switches or creates; "" when unresolvable. */
  branchSwitches?: Set<string>;
  /** Git bases (canonical) whose paths the command restores via `git checkout <ref> -- <path>`. */
  checkoutRestoreTargets?: Set<string>;
}

function analyzeTokens(tokens: Token[], state: EvalState, ctx: AnalyzerContext): void {
  let current: { words: Word[]; redirects: RedirectToken[] } = { words: [], redirects: [] };
  let pipelineBase: EvalState | null = null;
  let activePipeline = false;
  const stateStack: EvalState[] = [];
  let i = 0;

  const cloneState = (source: EvalState): EvalState => ({
    cwd: source.cwd,
    env: new Map(source.env),
  });

  const nested = (source: string, base: EvalState): void => {
    analyzeCommand(source, base.cwd, new Map(base.env), ctx);
  };

  const resolvePath = (text: string, base: EvalState): string | null => {
    const expanded = expandHome(text);
    if (isAbsolute(expanded)) return expanded;
    if (base.cwd === null) return null;
    return resolve(base.cwd, expanded);
  };

  const addTarget = (text: string, base: EvalState): void => {
    if (text === "/dev/null") return;
    const absolute = resolvePath(text, base);
    if (absolute === null) return;
    ctx.targets.add(canonicalizeAbsolute(absolute));
  };

  const addMention = (text: string, base: EvalState): void => {
    if (ctx.mentions === undefined || text === "") return;
    const absolute = resolvePath(text, base);
    if (absolute === null) return;
    ctx.mentions.add(canonicalizeAbsolute(absolute));
  };

  const expandWord = (word: Word, base: EvalState): ExpandedWord => {
    let text = "";
    let dynamic = false;
    for (const part of word.parts) {
      if (part.kind === "lit") {
        text += part.text;
      } else if (part.kind === "var") {
        const value = base.env.get(part.name);
        if (value === undefined || value === null) dynamic = true;
        else text += value;
      } else if (part.kind === "cmdsub") {
        nested(part.source, cloneState(base));
        dynamic = true;
      } else {
        dynamic = true;
      }
    }
    return { text, dynamic };
  };

  const flush = (separator: "sequence" | "pipeline" | "background" | "newline"): void => {
    const { words, redirects } = current;
    current = { words: [], redirects: [] };
    if (words.length === 0 && redirects.length === 0) return;
    if (separator === "pipeline") {
      if (!activePipeline) pipelineBase = cloneState(state);
      const base = pipelineBase ?? cloneState(state);
      processCommand(words, redirects, cloneState(base), true);
      activePipeline = true;
      return;
    }
    if (activePipeline) {
      const base = pipelineBase ?? cloneState(state);
      processCommand(words, redirects, cloneState(base), true);
      activePipeline = false;
      pipelineBase = null;
      return;
    }
    if (separator === "background") {
      processCommand(words, redirects, cloneState(state), true);
      return;
    }
    processCommand(words, redirects, state, false);
  };

  const processCommand = (
    words: Word[],
    redirects: RedirectToken[],
    base: EvalState,
    subshell: boolean,
  ): void => {
    const stdinScripts: string[] = [];
    for (const redirect of redirects) {
      if (OUTPUT_REDIRECTS.has(redirect.op) && redirect.target !== undefined) {
        const expanded = expandWord(redirect.target, base);
        if (!expanded.dynamic && expanded.text !== "") addTarget(expanded.text, base);
      } else if (redirect.op === ">&" && redirect.target !== undefined) {
        // `2>&1` and `>&-` duplicate/close descriptors; `>& file` redirects both streams to a file.
        const expanded = expandWord(redirect.target, base);
        if (!expanded.dynamic && expanded.text !== "" && !/^(?:\d+|-)$/.test(expanded.text)) {
          addTarget(expanded.text, base);
        }
      } else if (HEREDOCS.has(redirect.op)) {
        stdinScripts.push(redirect.heredocBody ?? "");
      } else if (redirect.op === "<<<" && redirect.target !== undefined) {
        const expanded = expandWord(redirect.target, base);
        if (!expanded.dynamic) stdinScripts.push(expanded.text);
      }
    }

    const expanded: ExpandedWord[] = [];
    for (const word of words) expanded.push(expandWord(word, base));

    if (ctx.mentions !== undefined) {
      for (const item of expanded) {
        if (!item.dynamic && item.text !== "") addMention(item.text, base);
      }
      for (const redirect of redirects) {
        if (redirect.target === undefined) continue;
        const expandedTarget = expandWord(redirect.target, base);
        if (!expandedTarget.dynamic && expandedTarget.text !== "") {
          addMention(expandedTarget.text, base);
        }
      }
    }

    // Leading assignments: NAME=value, applied to the command environment.
    let start = 0;
    let assigned = false;
    const localEnv = new Map(base.env);
    while (start < expanded.length) {
      const item = expanded[start] as ExpandedWord;
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(item.text);
      if (match === null) break;
      const name = match[1] as string;
      localEnv.set(name, item.dynamic ? null : (match[2] as string));
      start += 1;
      assigned = true;
    }
    const commandWords = expanded.slice(start);
    if (commandWords.length === 0) {
      if (assigned && !subshell) base.env = localEnv;
      return;
    }
    if (assigned) {
      const commandState: EvalState = { cwd: base.cwd, env: localEnv };
      dispatch(commandWords, commandState, stdinScripts);
      return;
    }
    dispatch(commandWords, base, stdinScripts);
  };

  const valuesOf = (items: ExpandedWord[]): { values: string[]; dynamics: boolean[] } => ({
    values: items.map((item) => item.text),
    dynamics: items.map((item) => item.dynamic),
  });

  const dispatch = (
    commandWords: ExpandedWord[],
    base: EvalState,
    stdinScripts: readonly string[],
  ): void => {
    // Strip shell group/negation punctuation and runner wrappers to find the real command.
    while (commandWords.length > 0) {
      const first = commandWords[0] as ExpandedWord;
      if (first.text === "{" || first.text === "!" || first.text === "}") {
        commandWords = commandWords.slice(1);
        continue;
      }
      break;
    }
    while (commandWords.length > 0) {
      commandWords = commandWords.slice();
      const last = commandWords[commandWords.length - 1] as ExpandedWord;
      if (last.text === "}") {
        commandWords = commandWords.slice(0, -1);
        continue;
      }
      break;
    }
    while (commandWords.length > 0) {
      const first = commandWords[0] as ExpandedWord;
      const name = basename(first.text);
      if (name === "command") {
        let skip = 1;
        let lookup = false;
        while (skip < commandWords.length) {
          const token = (commandWords[skip] as ExpandedWord).text;
          if (token === "--") {
            skip += 1;
            break;
          }
          if (token.startsWith("-") && token !== "-") {
            if (/[vV]/.test(token.slice(1))) lookup = true;
            skip += 1;
            continue;
          }
          break;
        }
        // `command -v`/`-V` only reports how a name resolves; it never runs it.
        if (lookup) return;
        commandWords = commandWords.slice(skip);
        continue;
      }
      if (name === "builtin" || name === "nohup" || name === "time") {
        let skip = 1;
        while (
          skip < commandWords.length &&
          (commandWords[skip] as ExpandedWord).text.startsWith("-")
        ) {
          skip += 1;
        }
        commandWords = commandWords.slice(skip);
        continue;
      }
      if (name === "exec") {
        let skip = 1;
        while (skip < commandWords.length) {
          const token = (commandWords[skip] as ExpandedWord).text;
          if (token === "-a") {
            skip += 2;
            continue;
          }
          if (token.startsWith("-")) {
            skip += 1;
            continue;
          }
          break;
        }
        commandWords = commandWords.slice(skip);
        continue;
      }
      if (name === "timeout" || name === "nice" || name === "stdbuf") {
        let skip = 1;
        while (skip < commandWords.length) {
          const token = (commandWords[skip] as ExpandedWord).text;
          if (!token.startsWith("-")) break;
          if (token === "-n" || token === "-i" || token === "-o" || token === "-e") skip += 2;
          else skip += 1;
        }
        if (name === "timeout") skip += 1;
        commandWords = commandWords.slice(skip);
        continue;
      }
      if (name === "env" || name === "sudo") {
        let skip = 1;
        while (skip < commandWords.length) {
          const token = (commandWords[skip] as ExpandedWord).text;
          if (token === "--") {
            skip += 1;
            break;
          }
          if (token.startsWith("-")) {
            if (
              token === "-u" ||
              token === "-C" ||
              token === "-g" ||
              token === "-h" ||
              token === "-p" ||
              token === "-r" ||
              token === "-t" ||
              token === "-U"
            ) {
              skip += 2;
            } else {
              skip += 1;
            }
            continue;
          }
          if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
            skip += 1;
            continue;
          }
          break;
        }
        commandWords = commandWords.slice(skip);
        continue;
      }
      break;
    }
    if (commandWords.length === 0) return;
    const { values, dynamics } = valuesOf(commandWords);
    const cmd = basename(values[0] as string);
    const args = values.slice(1);
    const argDynamic = dynamics.slice(1);

    const addArg = (index: number): void => {
      if (argDynamic[index] === true) return;
      const value = args[index];
      if (value === undefined || value === "") return;
      addTarget(value, base);
    };
    const addResolved = (value: string): void => {
      if (value !== "") addTarget(value, base);
    };
    const operands = (valueOptions: ReadonlySet<string> = new Set()): string[] => {
      const out: string[] = [];
      let endOptions = false;
      for (let k = 0; k < args.length; k += 1) {
        const arg = args[k] as string;
        if (!endOptions && arg === "--") {
          endOptions = true;
          continue;
        }
        if (!endOptions && arg.startsWith("-") && arg !== "-") {
          if (valueOptions.has(arg)) k += 1;
          else if (arg.startsWith("--") && arg.includes("=")) {
            // --opt=value consumes itself
          }
          continue;
        }
        if (argDynamic[k] !== true) out.push(arg);
      }
      return out;
    };

    if (cmd === "cd") {
      let target: string | undefined;
      let dynamic = false;
      for (let k = 0; k < args.length; k += 1) {
        const arg = args[k] as string;
        if (arg === "--") continue;
        if (arg === "-") {
          base.cwd = null;
          return;
        }
        target = arg;
        dynamic = argDynamic[k] === true;
        break;
      }
      if (target === undefined) {
        base.cwd = homedir();
        return;
      }
      if (dynamic) {
        base.cwd = null;
        return;
      }
      if (base.cwd === null) return;
      base.cwd = resolve(base.cwd, expandHome(target));
      return;
    }
    if (
      cmd === "export" ||
      cmd === "local" ||
      cmd === "declare" ||
      cmd === "typeset" ||
      cmd === "readonly"
    ) {
      for (let k = 0; k < args.length; k += 1) {
        const arg = args[k] as string;
        const match = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(arg);
        if (match !== null) {
          base.env.set(match[1] as string, argDynamic[k] === true ? null : (match[2] as string));
        }
      }
      return;
    }
    if (cmd === "unset") {
      for (const arg of args) base.env.delete(arg);
      return;
    }
    if (cmd === "eval") {
      const literal = args.filter((_, index) => argDynamic[index] !== true);
      if (literal.length > 0) nested(literal.join(" "), base);
      return;
    }
    if (SHELLS.has(cmd)) {
      let code: string | undefined;
      let codeDynamic = false;
      let script: string | undefined;
      let noExec = false;
      let k = 0;
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "--") {
          k += 1;
          break;
        }
        if (arg === "--noexec") {
          noExec = true;
          k += 1;
          continue;
        }
        if (arg === "-o" || arg === "+o") {
          if (arg === "-o" && args[k + 1] === "noexec") noExec = true;
          k += 2;
          continue;
        }
        if (arg === "-O" || arg === "+O" || arg === "--rcfile" || arg === "--init-file") {
          k += 2;
          continue;
        }
        if (arg.startsWith("-") && arg !== "-") {
          const cluster = arg.startsWith("--") ? "" : arg.slice(1);
          if (cluster.includes("n")) noExec = true;
          const cIndex = cluster.indexOf("c");
          if (cIndex >= 0) {
            const rest = cluster.slice(cIndex + 1);
            if (rest !== "") {
              code = rest;
              codeDynamic = argDynamic[k] === true;
              k += 1;
            } else if (k + 1 < args.length) {
              code = args[k + 1] as string;
              codeDynamic = argDynamic[k + 1] === true;
              k += 2;
            } else {
              k += 1;
            }
            break;
          }
          k += 1;
          continue;
        }
        break;
      }
      // Syntax checking (`-n` / `--noexec`) reads the script without running any command.
      if (noExec) return;
      if (code === undefined) {
        script = args[k];
        if (script === undefined || script === "-") {
          if (stdinScripts.length > 0) code = stdinScripts.join("\n");
        }
      }
      if (code !== undefined && !codeDynamic) nested(code, cloneState(base));
      return;
    }
    if (cmd === "rm" || cmd === "unlink" || cmd === "rmdir") {
      for (const path of operands()) addResolved(path);
      return;
    }
    if (cmd === "mkdir") {
      for (const path of operands(new Set(["-m", "--mode"]))) addResolved(path);
      return;
    }
    if (cmd === "touch") {
      for (const path of operands(new Set(["-d", "-t", "-r", "--date", "--reference"]))) {
        addResolved(path);
      }
      return;
    }
    if (cmd === "truncate") {
      for (const path of operands(new Set(["-s", "-r", "--size", "--reference"]))) {
        addResolved(path);
      }
      return;
    }
    if (cmd === "chmod" || cmd === "chown" || cmd === "chgrp") {
      const list = operands();
      for (const path of list.slice(1)) addResolved(path);
      return;
    }
    if (cmd === "ln") {
      let targetDir: string | undefined;
      const list: string[] = [];
      let k = 0;
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "--") {
          k += 1;
          while (k < args.length) {
            if (argDynamic[k] !== true) list.push(args[k] as string);
            k += 1;
          }
          break;
        }
        if (arg === "-t" || arg === "--target-directory") {
          const value = args[k + 1];
          if (value !== undefined && argDynamic[k + 1] !== true) targetDir = value;
          k += 2;
          continue;
        }
        if (arg.startsWith("--target-directory=")) {
          if (argDynamic[k] !== true) targetDir = arg.slice("--target-directory=".length);
          k += 1;
          continue;
        }
        if (arg.startsWith("-") && arg !== "-") {
          k += 1;
          continue;
        }
        if (argDynamic[k] !== true) list.push(arg);
        k += 1;
      }
      if (targetDir !== undefined) addResolved(targetDir);
      else if (list.length === 1) addTarget(".", base);
      else if (list.length >= 2) addResolved(list[list.length - 1] as string);
      return;
    }
    if (cmd === "tee") {
      for (const path of operands()) addResolved(path);
      return;
    }
    if (cmd === "cp" || cmd === "install") {
      let dest: string | undefined;
      let k = 0;
      const list: string[] = [];
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "--") {
          k += 1;
          while (k < args.length) {
            if (argDynamic[k] !== true) list.push(args[k] as string);
            k += 1;
          }
          break;
        }
        if (arg === "-t" || arg === "--target-directory") {
          const value = args[k + 1];
          if (value !== undefined && argDynamic[k + 1] !== true) dest = value;
          k += 2;
          continue;
        }
        if (arg.startsWith("--target-directory=")) {
          if (argDynamic[k] !== true) dest = arg.slice("--target-directory=".length);
          k += 1;
          continue;
        }
        if (arg.startsWith("-") && arg !== "-") {
          if (arg === "-S" || arg === "--suffix" || arg === "-m" || arg === "--mode") k += 2;
          else k += 1;
          continue;
        }
        if (argDynamic[k] !== true) list.push(arg);
        k += 1;
      }
      if (dest !== undefined) addResolved(dest);
      else if (list.length >= 2) addResolved(list[list.length - 1] as string);
      return;
    }
    if (cmd === "mv") {
      let dest: string | undefined;
      let k = 0;
      const list: string[] = [];
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "--") {
          k += 1;
          while (k < args.length) {
            if (argDynamic[k] !== true) list.push(args[k] as string);
            k += 1;
          }
          break;
        }
        if (arg === "-t" || arg === "--target-directory") {
          const value = args[k + 1];
          if (value !== undefined && argDynamic[k + 1] !== true) dest = value;
          k += 2;
          continue;
        }
        if (arg.startsWith("--target-directory=")) {
          if (argDynamic[k] !== true) dest = arg.slice("--target-directory=".length);
          k += 1;
          continue;
        }
        if (arg.startsWith("-") && arg !== "-") {
          if (arg === "-S" || arg === "--suffix") k += 2;
          else k += 1;
          continue;
        }
        if (argDynamic[k] !== true) list.push(arg);
        k += 1;
      }
      if (dest !== undefined) addResolved(dest);
      for (const path of list) addResolved(path);
      return;
    }
    if (cmd === "sort") {
      let k = 0;
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "-o" || arg === "--output") {
          const value = args[k + 1];
          if (value !== undefined && argDynamic[k + 1] !== true) addResolved(value);
          k += 2;
          continue;
        }
        if (arg.startsWith("--output=")) {
          if (argDynamic[k] !== true) addResolved(arg.slice("--output=".length));
        }
        k += 1;
      }
      return;
    }
    if (cmd === "dd") {
      for (let k = 0; k < args.length; k += 1) {
        const arg = args[k] as string;
        if (arg.startsWith("of=") && argDynamic[k] !== true) addResolved(arg.slice(3));
      }
      return;
    }
    if (cmd === "patch") {
      if (args.includes("--dry-run")) return;
      let out: string | undefined;
      let directory: string | undefined;
      let k = 0;
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "-o" || arg === "--output") {
          if (args[k + 1] !== undefined && argDynamic[k + 1] !== true) out = args[k + 1] as string;
          k += 2;
          continue;
        }
        if (arg === "-d" || arg === "--directory") {
          if (args[k + 1] !== undefined && argDynamic[k + 1] !== true) {
            directory = args[k + 1] as string;
          }
          k += 2;
          continue;
        }
        k += 1;
      }
      if (out !== undefined) addResolved(out);
      else if (directory !== undefined) addResolved(directory);
      else addTarget(".", base);
      return;
    }
    if (cmd === "sed") {
      let inPlace = false;
      let hasScriptOption = false;
      const files: string[] = [];
      let k = 0;
      let endOptions = false;
      while (k < args.length) {
        const arg = args[k] as string;
        if (!endOptions && arg === "--") {
          endOptions = true;
          k += 1;
          continue;
        }
        if (!endOptions && arg.startsWith("-") && arg !== "-") {
          if (arg === "-e" || arg === "--expression") {
            hasScriptOption = true;
            k += 2;
            continue;
          }
          if (arg === "-f" || arg === "--file") {
            hasScriptOption = true;
            k += 2;
            continue;
          }
          if (arg === "-i" || arg.startsWith("-i") || arg.startsWith("--in-place")) {
            inPlace = true;
            k += 1;
            continue;
          }
          if (arg === "-l") k += 2;
          else k += 1;
          continue;
        }
        if (argDynamic[k] !== true) files.push(arg);
        k += 1;
      }
      if (!inPlace) return;
      const targets = hasScriptOption ? files : files.slice(1);
      for (const path of targets) addResolved(path);
      return;
    }
    if (cmd === "perl") {
      let inPlace = false;
      const files: string[] = [];
      let k = 0;
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "--") {
          k += 1;
          break;
        }
        if (arg.startsWith("-") && arg !== "-") {
          const cluster = arg.slice(1);
          let consumesNext = false;
          let codeFlag = false;
          for (let c = 0; c < cluster.length; c += 1) {
            const flag = cluster[c] as string;
            if (flag === "i") {
              inPlace = true;
              continue;
            }
            if (flag === "e" || flag === "E") {
              consumesNext = c === cluster.length - 1;
              codeFlag = true;
              break;
            }
            if (flag === "M" || flag === "I") {
              consumesNext = c === cluster.length - 1;
              break;
            }
          }
          k += consumesNext ? 2 : 1;
          if (codeFlag) continue;
          continue;
        }
        break;
      }
      while (k < args.length) {
        if (argDynamic[k] !== true) files.push(args[k] as string);
        k += 1;
      }
      if (inPlace) for (const path of files) addResolved(path);
      return;
    }
    if (cmd === "awk" || cmd === "gawk" || cmd === "mawk") {
      let inPlace = false;
      let hasProgramFile = false;
      const files: string[] = [];
      let k = 0;
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "--") {
          k += 1;
          break;
        }
        if (arg.startsWith("-") && arg !== "-") {
          if (arg === "-i" || arg === "--include") {
            if (args[k + 1] === "inplace") inPlace = true;
            k += 2;
            continue;
          }
          if (arg === "-iinplace") {
            inPlace = true;
            k += 1;
            continue;
          }
          if (arg === "-f" || arg === "--file") {
            hasProgramFile = true;
            k += 2;
            continue;
          }
          if (arg === "-v" || arg === "-F" || arg === "--assign" || arg === "--field-separator") {
            k += 2;
            continue;
          }
          k += 1;
          continue;
        }
        break;
      }
      let skippedProgram = hasProgramFile;
      while (k < args.length) {
        if (!skippedProgram) {
          skippedProgram = true;
          k += 1;
          continue;
        }
        if (argDynamic[k] !== true) files.push(args[k] as string);
        k += 1;
      }
      if (inPlace) for (const path of files) addResolved(path);
      return;
    }
    if (cmd === "git") {
      analyzeGit(args, argDynamic, base);
      return;
    }
    if (/^python(?:\d+(?:\.\d+)?)?$/.test(cmd) || /^pypy\d?$/.test(cmd)) {
      let code: string | undefined;
      let codeDynamic = false;
      let script: string | undefined;
      let k = 0;
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "--") {
          k += 1;
          break;
        }
        if (arg.startsWith("-") && arg !== "-") {
          if (arg === "-c") {
            if (k + 1 < args.length) {
              code = args[k + 1] as string;
              codeDynamic = argDynamic[k + 1] === true;
            }
            k += 2;
            continue;
          }
          if (arg.startsWith("-c") && arg.length > 2) {
            code = arg.slice(2);
            codeDynamic = argDynamic[k] === true;
            k += 1;
            continue;
          }
          if (arg === "-W" || arg === "-X") {
            k += 2;
            continue;
          }
          k += 1;
          continue;
        }
        break;
      }
      script = args[k];
      if (code === undefined && (script === undefined || script === "-")) {
        if (stdinScripts.length > 0) code = stdinScripts.join("\n");
      }
      if (code !== undefined && !codeDynamic) analyzeCode(code, "python", base, ctx);
      return;
    }
    if (cmd === "node" || cmd === "nodejs") {
      let code: string | undefined;
      let codeDynamic = false;
      let script: string | undefined;
      let k = 0;
      while (k < args.length) {
        const arg = args[k] as string;
        if (arg === "--") {
          k += 1;
          break;
        }
        if (arg.startsWith("-") && arg !== "-") {
          if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print") {
            if (k + 1 < args.length) {
              code = args[k + 1] as string;
              codeDynamic = argDynamic[k + 1] === true;
            }
            k += 2;
            continue;
          }
          if (arg === "--input-type" || arg === "--require" || arg === "--loader") {
            k += 2;
            continue;
          }
          k += 1;
          continue;
        }
        break;
      }
      script = args[k];
      if (code === undefined && (script === undefined || script === "-")) {
        if (stdinScripts.length > 0) code = stdinScripts.join("\n");
      }
      if (code !== undefined && !codeDynamic) analyzeCode(code, "js", base, ctx);
      return;
    }
  };

  const analyzeGit = (args: string[], argDynamic: boolean[], base: EvalState): void => {
    let gitBase: string | null = base.cwd;
    let k = 0;
    while (k < args.length) {
      const arg = args[k] as string;
      if (arg === "--") {
        k += 1;
        break;
      }
      if (!arg.startsWith("-") || arg === "-") break;
      if (arg === "-C") {
        const value = args[k + 1];
        if (value === undefined || argDynamic[k + 1] === true || gitBase === null) gitBase = null;
        else gitBase = resolve(gitBase, expandHome(value));
        k += 2;
        continue;
      }
      if (arg.startsWith("-C") && arg.length > 2) {
        if (argDynamic[k] === true || gitBase === null) gitBase = null;
        else gitBase = resolve(gitBase, expandHome(arg.slice(2)));
        k += 1;
        continue;
      }
      if (
        arg === "-c" ||
        arg === "--namespace" ||
        arg === "--super-prefix" ||
        arg === "--config-env"
      ) {
        k += 2;
        continue;
      }
      if (arg === "--git-dir" || arg === "--work-tree" || arg === "--exec-path") {
        const value = args[k + 1];
        if (arg === "--work-tree") {
          if (value === undefined || argDynamic[k + 1] === true || gitBase === null) gitBase = null;
          else gitBase = resolve(gitBase, expandHome(value));
        }
        k += 2;
        continue;
      }
      if (arg.startsWith("--work-tree=")) {
        if (argDynamic[k] === true || gitBase === null) gitBase = null;
        else gitBase = resolve(gitBase, expandHome(arg.slice("--work-tree=".length)));
        k += 1;
        continue;
      }
      k += 1;
    }
    const sub = args[k];
    if (sub === undefined) return;
    const rest = args.slice(k + 1);
    const restDynamic = argDynamic.slice(k + 1);
    // Branch switches and creations move the checkout itself, so they are recorded separately
    // from file writes: `git switch ...`, `git checkout -b/-B/--orphan ...`, and a bare
    // `git checkout <branch>` (no `--` path restore). A resolvable git base is recorded
    // canonicalized; an unresolvable one (dynamic `-C`/cwd) records "" so a caller that only
    // asks "does this switch somewhere?" still sees it, while base-scoped callers ignore it.
    const detectBranchSwitch = (): boolean => {
      if (rest[0] === "--help" || rest[0] === "-h") return false;
      if (sub === "switch") {
        let acts = false;
        for (let j = 0; j < rest.length; j += 1) {
          const arg = rest[j] as string;
          if (arg === "--") {
            if (rest[j + 1] !== undefined) acts = true;
            break;
          }
          if (arg.startsWith("-") && arg !== "-") {
            if (arg === "-c" || arg === "-C" || arg === "--create" || arg === "--force-create") {
              acts = true;
              j += 1;
            } else if (
              arg.startsWith("--create=") ||
              arg.startsWith("--force-create=") ||
              (arg.length > 2 && !arg.startsWith("--") && /-[cC]/.test(arg.slice(0, 2)))
            ) {
              acts = true;
            } else if (arg === "--detach" || arg === "-d") {
              acts = true;
            }
            continue;
          }
          acts = true;
        }
        return acts;
      }
      if (sub === "checkout") {
        let creates = false;
        const operands: string[] = [];
        let dashDash = false;
        for (let j = 0; j < rest.length; j += 1) {
          const arg = rest[j] as string;
          if (arg === "--") {
            // `git checkout <ref> -- <path>...` restores paths from `<ref>`; HEAD does not move,
            // so any earlier operand is a tree-ish, never a branch switch.
            dashDash = true;
            break;
          }
          if (arg.startsWith("-") && arg !== "-") {
            const cluster = arg.startsWith("--") ? "" : arg.slice(1);
            if (arg === "-b" || arg === "-B" || arg === "--orphan") {
              creates = true;
              j += 1;
            } else if (arg.startsWith("--orphan=") || /[bB]/.test(cluster)) {
              creates = true;
              if (/[bB]$/.test(cluster)) j += 1;
            } else if (arg === "--pathspec-from-file" || arg === "--conflict") {
              j += 1;
            }
            continue;
          }
          operands.push(arg);
        }
        if (creates) return true;
        if (dashDash) return false;
        if (operands.includes("-")) return true;
        // `git checkout <tree-ish> <path>...` restores paths without `--`: two or more operands
        // never move the branch (the first is the tree-ish, the rest are pathspecs).
        if (operands.length >= 2) return false;
        if (operands.length === 0) return false;
        const arg = operands[0] as string;
        // Path restores (`git checkout .`, an existing path) never switch.
        if (
          arg === "." ||
          arg === ".." ||
          arg.startsWith("./") ||
          arg.startsWith("../") ||
          /[*?[]/.test(arg) ||
          (gitBase !== null && existsSync(resolve(gitBase, arg)))
        ) {
          return false;
        }
        return true;
      }
      return false;
    };
    if (ctx.branchSwitches !== undefined && detectBranchSwitch()) {
      ctx.branchSwitches.add(gitBase === null ? "" : canonicalizeAbsolute(gitBase));
    }
    if (gitBase === null) return;
    const record = (): void => {
      ctx.targets.add(canonicalizeAbsolute(gitBase as string));
    };
    if (GIT_WRITE_SUBCOMMANDS.has(sub)) {
      if (sub === "apply" && rest.includes("--check")) return;
      record();
      return;
    }
    if (sub === "stash") {
      const action = rest[0];
      if (action === "list" || action === "show") return;
      record();
      return;
    }
    if (sub === "restore") {
      record();
      return;
    }
    if (sub === "checkout") {
      if (rest.includes("-b") || rest.includes("-B") || rest.includes("--orphan")) return;
      const operandsList = rest.filter((arg) => !arg.startsWith("-"));
      if (rest.includes("--") || operandsList.length >= 2) {
        record();
        ctx.checkoutRestoreTargets?.add(canonicalizeAbsolute(gitBase as string));
        return;
      }
      if (operandsList.length === 0) return;
      for (const operand of operandsList) {
        if (
          operand === "." ||
          operand === ".." ||
          operand.startsWith("./") ||
          operand.startsWith("../") ||
          /[*?[]/.test(operand) ||
          existsSync(resolve(gitBase as string, operand))
        ) {
          record();
          return;
        }
      }
      return;
    }
    if (sub === "switch") {
      if (rest.includes("-f") || rest.includes("--force") || rest.includes("--discard-changes")) {
        record();
      }
    }
    void restDynamic;
  };

  while (i < tokens.length) {
    const token = tokens[i] as Token;
    if (token.kind === "word") {
      current.words.push(token.word);
      i += 1;
      continue;
    }
    if (token.kind === "redir") {
      current.redirects.push(token);
      i += 1;
      continue;
    }
    const op = token.op;
    if (op === "(") {
      flush("sequence");
      stateStack.push(cloneState(state));
      i += 1;
      continue;
    }
    if (op === ")") {
      flush("sequence");
      const restored = stateStack.pop();
      if (restored !== undefined) {
        state.cwd = restored.cwd;
        state.env = restored.env;
      }
      i += 1;
      continue;
    }
    if (op === "|") {
      flush("pipeline");
      i += 1;
      continue;
    }
    if (op === "\n") {
      flush("newline");
      i += 1;
      continue;
    }
    if (op === "&&" || op === "||" || op === ";") {
      flush("sequence");
      i += 1;
      continue;
    }
    if (op === "&") {
      flush("background");
      i += 1;
      continue;
    }
    i += 1;
  }
  flush("sequence");
  // A subshell still open at end of input forgets its local changes.
  while (stateStack.length > 0) stateStack.pop();
}

interface CodeToken {
  kind: "ident" | "string" | "dynamicString" | "punct";
  value: string;
}

function tokenizeCode(code: string, language: "python" | "js"): CodeToken[] {
  const tokens: CodeToken[] = [];
  let i = 0;
  const push = (kind: CodeToken["kind"], value: string): void => {
    tokens.push({ kind, value });
  };
  while (i < code.length) {
    const ch = code[i] as string;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (language === "python" && ch === "#") {
      while (i < code.length && code[i] !== "\n") i += 1;
      continue;
    }
    if (language === "js" && ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i += 1;
      continue;
    }
    if (language === "js" && ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    // Python string prefixes.
    let prefixLength = 0;
    if (language === "python") {
      while (prefixLength < 2 && /[rRbBfFuU]/.test(code[i + prefixLength] ?? "")) {
        prefixLength += 1;
      }
      if (!/['"]/.test(code[i + prefixLength] ?? "")) prefixLength = 0;
    }
    const quotePos = i + prefixLength;
    const quote = code[quotePos];
    if (quote === "'" || quote === '"' || (language === "js" && quote === "`")) {
      const prefix = code.slice(i, quotePos).toLowerCase();
      const isTemplate = language === "js" && quote === "`";
      const triple =
        language === "python" && code.slice(quotePos, quotePos + 3) === quote.repeat(3);
      let j = quotePos + (triple ? 3 : 1);
      let value = "";
      let dynamic = false;
      while (j < code.length) {
        const c = code[j] as string;
        if (triple && code.slice(j, j + 3) === quote.repeat(3)) {
          j += 3;
          break;
        }
        if (!triple && c === quote) {
          j += 1;
          break;
        }
        if (c === "\\") {
          const next = code[j + 1];
          if (next !== undefined) {
            value += next === "n" ? "\n" : next === "t" ? "\t" : next;
            j += 2;
          } else {
            j += 1;
          }
          continue;
        }
        if (isTemplate && c === "$" && code[j + 1] === "{") dynamic = true;
        if (language === "python" && prefix.includes("f") && c === "{") dynamic = true;
        value += c;
        j += 1;
      }
      push(dynamic ? "dynamicString" : "string", value);
      i = j;
      continue;
    }
    if (isNameStart(ch) || (language === "js" && ch === "$")) {
      let end = i + 1;
      while (end < code.length && /[A-Za-z0-9_$]/.test(code[end] as string)) end += 1;
      push("ident", code.slice(i, end));
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < code.length && /[0-9._xXa-fA-F]/.test(code[end] as string)) end += 1;
      push("punct", code.slice(i, end));
      i = end;
      continue;
    }
    push("punct", ch);
    i += 1;
  }
  return tokens;
}

function analyzeCode(
  code: string,
  language: "python" | "js",
  base: EvalState,
  ctx: AnalyzerContext,
): void {
  const tokens = tokenizeCode(code, language);
  const strings = new Map<string, string>();
  const paths = new Map<string, string>();
  const mentionPathText = (text: string): void => {
    if (ctx.mentions === undefined) return;
    const expanded = expandHome(text);
    const absolute = isAbsolute(expanded)
      ? expanded
      : base.cwd === null
        ? null
        : resolve(base.cwd, expanded);
    if (absolute !== null) ctx.mentions.add(canonicalizeAbsolute(absolute));
  };
  const resolvePathText = (text: string): void => {
    const expanded = expandHome(text);
    const absolute = isAbsolute(expanded)
      ? expanded
      : base.cwd === null
        ? null
        : resolve(base.cwd, expanded);
    if (absolute !== null) ctx.targets.add(canonicalizeAbsolute(absolute));
    mentionPathText(text);
  };
  const tokenAt = (index: number): CodeToken | undefined => tokens[index];
  const argValue = (index: number): string | null => {
    const token = tokenAt(index);
    if (token === undefined) return null;
    if (token.kind === "string") return token.value;
    if (token.kind === "ident") {
      const mapped = paths.get(token.value) ?? strings.get(token.value);
      if (mapped !== undefined) return mapped;
    }
    return null;
  };
  const isPunct = (index: number, value: string): boolean => {
    const token = tokenAt(index);
    return token !== undefined && token.kind === "punct" && token.value === value;
  };
  const isIdent = (index: number, value?: string): boolean => {
    const token = tokenAt(index);
    return (
      token !== undefined &&
      token.kind === "ident" &&
      (value === undefined || token.value === value)
    );
  };
  const WRITE_MODE = /[wax+]/;
  const PATH_WRITERS: ReadonlySet<string> = new Set([
    "write_text",
    "write_bytes",
    "touch",
    "unlink",
    "mkdir",
    "rmdir",
  ]);
  const PATH_TWO_ARG: ReadonlySet<string> = new Set(["rename", "replace"]);
  const OS_WRITERS: ReadonlySet<string> = new Set([
    "remove",
    "unlink",
    "rmdir",
    "mkdir",
    "makedirs",
    "chmod",
    "truncate",
  ]);
  const OS_TWO_ARG: ReadonlySet<string> = new Set(["rename", "replace", "link", "symlink"]);
  const SHUTIL_WRITERS: ReadonlySet<string> = new Set(["rmtree"]);
  const SHUTIL_COPY: ReadonlySet<string> = new Set(["copy", "copy2", "copyfile", "move"]);
  const JS_FS_WRITERS: ReadonlySet<string> = new Set([
    "writeFileSync",
    "writeFile",
    "appendFileSync",
    "appendFile",
    "unlinkSync",
    "unlink",
    "rmSync",
    "rm",
    "rmdirSync",
    "rmdir",
    "mkdirSync",
    "mkdir",
    "truncateSync",
    "truncate",
    "createWriteStream",
    "writeFileUTF8",
  ]);
  const JS_FS_TWO_ARG: ReadonlySet<string> = new Set([
    "renameSync",
    "rename",
    "copyFileSync",
    "copyFile",
    "cpSync",
    "cp",
  ]);
  const JS_FS_READERS: ReadonlySet<string> = new Set([
    "readFileSync",
    "readFile",
    "createReadStream",
  ]);

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i] as CodeToken;
    // Assignments of literal paths and strings.
    if (token.kind === "ident" && isPunct(i + 1, "=")) {
      if (isIdent(i + 2, "Path") && isPunct(i + 3, "(")) {
        const path = argValue(i + 4);
        if (path !== null && isPunct(i + 5, ")")) {
          paths.set(token.value, path);
          i += 6;
          continue;
        }
      }
      if (isIdent(i + 2, "open") && isPunct(i + 3, "(")) {
        const path = argValue(i + 4);
        if (path !== null && isPunct(i + 5, ",")) {
          const mode = argValue(i + 6);
          if (mode !== null && WRITE_MODE.test(mode)) resolvePathText(path);
        }
      }
      if (language === "js" && (isIdent(i + 2) || tokenAt(i + 2)?.kind === "string")) {
        const rhs = tokenAt(i + 2);
        if (rhs !== undefined && rhs.kind === "string") strings.set(token.value, rhs.value);
      }
      if (tokenAt(i + 2)?.kind === "string") {
        strings.set(token.value, (tokenAt(i + 2) as CodeToken).value);
      }
    }

    // Path("literal").write_* / .open("w") / .rename("x")
    if (isIdent(i, "Path") && isPunct(i + 1, "(")) {
      const path = argValue(i + 2);
      if (path !== null && isPunct(i + 3, ")") && isPunct(i + 4, ".")) {
        const method = tokenAt(i + 5);
        if (method?.kind === "ident" && isPunct(i + 6, "(")) {
          if (PATH_WRITERS.has(method.value)) resolvePathText(path);
          else if (PATH_TWO_ARG.has(method.value)) {
            const dest = argValue(i + 7);
            if (dest !== null) resolvePathText(dest);
          } else if (method.value === "read_text" || method.value === "read_bytes") {
            mentionPathText(path);
          } else if (method.value === "open") {
            mentionPathText(path);
            const mode = argValue(i + 7);
            if (mode !== null && WRITE_MODE.test(mode)) resolvePathText(path);
          }
        }
      }
    }

    // variable.write_text(...) / variable.rename("x")
    if (token.kind === "ident" && paths.has(token.value) && isPunct(i + 1, ".")) {
      const method = tokenAt(i + 2);
      if (method?.kind === "ident" && isPunct(i + 3, "(")) {
        const path = paths.get(token.value) as string;
        if (PATH_WRITERS.has(method.value)) resolvePathText(path);
        else if (PATH_TWO_ARG.has(method.value)) {
          const dest = argValue(i + 4);
          if (dest !== null) resolvePathText(dest);
        } else if (method.value === "read_text" || method.value === "read_bytes") {
          mentionPathText(path);
        } else if (method.value === "open") {
          mentionPathText(path);
          const mode = argValue(i + 4);
          if (mode !== null && WRITE_MODE.test(mode)) resolvePathText(path);
        }
      }
    }

    // Builtin open("path", "w").
    if (isIdent(i, "open") && isPunct(i + 1, "(")) {
      const path = argValue(i + 2);
      if (path !== null) {
        mentionPathText(path);
        if (isPunct(i + 3, ",")) {
          const mode = argValue(i + 4);
          if (mode !== null && WRITE_MODE.test(mode)) resolvePathText(path);
        }
      }
    }

    // Module calls: os.*, shutil.*, fs.* / require("fs").*
    if (token.kind === "ident" && isPunct(i + 1, ".")) {
      let moduleName: string | null = null;
      let cursor = 0;
      if (token.value === "os" || token.value === "shutil" || token.value === "fs") {
        moduleName = token.value;
        cursor = 2;
      } else if (token.value === "require" && isPunct(i + 1, "(")) {
        const module = argValue(i + 2);
        if (module !== null && /^(?:node:)?fs$/.test(module) && isPunct(i + 3, ")")) {
          moduleName = "fs";
          cursor = 4;
        }
      }
      if (moduleName !== null) {
        // Allow one extra property hop like fs.promises.writeFile.
        while (isIdent(i + cursor) && isPunct(i + cursor + 1, ".")) cursor += 2;
        const method = tokenAt(i + cursor);
        if (method?.kind === "ident" && isPunct(i + cursor + 1, "(")) {
          const argStart = i + cursor + 2;
          if (moduleName === "os") {
            if (OS_WRITERS.has(method.value)) {
              const target = argValue(argStart);
              if (target !== null) resolvePathText(target);
            } else if (OS_TWO_ARG.has(method.value)) {
              const first = argValue(argStart);
              if (first !== null) resolvePathText(first);
              if (isPunct(argStart + 1, ",")) {
                const second = argValue(argStart + 2);
                if (second !== null) resolvePathText(second);
              }
            }
          } else if (moduleName === "shutil") {
            if (SHUTIL_WRITERS.has(method.value)) {
              const target = argValue(argStart);
              if (target !== null) resolvePathText(target);
            } else if (SHUTIL_COPY.has(method.value)) {
              if (method.value === "move") {
                const source = argValue(argStart);
                if (source !== null) resolvePathText(source);
              }
              if (isPunct(argStart + 1, ",")) {
                const dest = argValue(argStart + 2);
                if (dest !== null) resolvePathText(dest);
              }
            }
          } else if (moduleName === "fs") {
            if (JS_FS_WRITERS.has(method.value)) {
              const target = argValue(argStart);
              if (target !== null) resolvePathText(target);
            } else if (JS_FS_READERS.has(method.value)) {
              const target = argValue(argStart);
              if (target !== null) mentionPathText(target);
            } else if (method.value === "openSync" || method.value === "open") {
              const target = argValue(argStart);
              if (target !== null) mentionPathText(target);
              if (target !== null && isPunct(argStart + 1, ",")) {
                const mode = argValue(argStart + 2);
                if (mode !== null && WRITE_MODE.test(mode)) resolvePathText(target);
              }
            } else if (JS_FS_TWO_ARG.has(method.value)) {
              const first = argValue(argStart);
              if (first !== null) resolvePathText(first);
              if (isPunct(argStart + 1, ",")) {
                const second = argValue(argStart + 2);
                if (second !== null) resolvePathText(second);
              }
            }
          }
        }
      }
    }

    // Direct fs calls without the module prefix (import { writeFileSync } from "node:fs").
    if (
      language === "js" &&
      token.kind === "ident" &&
      (JS_FS_WRITERS.has(token.value) ||
        JS_FS_TWO_ARG.has(token.value) ||
        JS_FS_READERS.has(token.value)) &&
      isPunct(i + 1, "(")
    ) {
      const first = argValue(i + 2);
      if (first !== null) {
        if (JS_FS_READERS.has(token.value)) mentionPathText(first);
        else if (JS_FS_WRITERS.has(token.value)) resolvePathText(first);
        else {
          resolvePathText(first);
          if (isPunct(i + 3, ",")) {
            const second = argValue(i + 4);
            if (second !== null) resolvePathText(second);
          }
        }
      }
    }
    i += 1;
  }
}

function analyzeCommand(
  command: string,
  cwd: string | null,
  env: Map<string, string | null>,
  ctx: AnalyzerContext,
): void {
  const tokens = lex(command);
  analyzeTokens(tokens, { cwd, env }, ctx);
}

/**
 * Absolute canonical paths this bash command provably writes. An empty list means the command is
 * read-only, writes only to paths the analyzer cannot prove, or is an unrecognized CLI.
 */
export function bashWriteTargets(command: string, cwd: string = process.cwd()): string[] {
  if (typeof command !== "string" || command.trim() === "") return [];
  const ctx: AnalyzerContext = { targets: new Set() };
  try {
    const env = new Map<string, string | null>();
    const home = process.env.HOME;
    if (home !== undefined) env.set("HOME", home);
    analyzeCommand(command, cwd, env, ctx);
  } catch {
    return [];
  }
  return [...ctx.targets];
}

/**
 * Absolute canonical paths this bash command literally mentions (words and redirect targets,
 * plus literal paths in inline Python/Node code). Dynamic words stay uncollected.
 */
export function bashPathMentions(command: string, cwd: string = process.cwd()): string[] {
  if (typeof command !== "string" || command.trim() === "") return [];
  const ctx: AnalyzerContext = { targets: new Set(), mentions: new Set() };
  try {
    const env = new Map<string, string | null>();
    const home = process.env.HOME;
    if (home !== undefined) env.set("HOME", home);
    analyzeCommand(command, cwd, env, ctx);
  } catch {
    return [];
  }
  return [...(ctx.mentions ?? [])];
}

/**
 * Whether this bash command switches or creates a branch in some checkout: a `git switch`
 * action, a `git checkout -b/-B/--orphan`, or a bare `git checkout <branch>`. Read-only Git
 * commands and file restores (`git checkout -- <path>`, `git checkout .`) never count.
 */
export function bashSwitchesBranch(command: string, cwd: string = process.cwd()): boolean {
  if (typeof command !== "string" || command.trim() === "") return false;
  const ctx: AnalyzerContext = { targets: new Set(), branchSwitches: new Set() };
  try {
    const env = new Map<string, string | null>();
    const home = process.env.HOME;
    if (home !== undefined) env.set("HOME", home);
    analyzeCommand(command, cwd, env, ctx);
  } catch {
    return false;
  }
  return (ctx.branchSwitches?.size ?? 0) > 0;
}

/**
 * Canonical checkout bases whose branch this bash command provably switches or creates (via
 * `cd` tracking and `git -C`). Switches whose base cannot be resolved statically are omitted.
 */
export function bashBranchSwitchTargets(command: string, cwd: string = process.cwd()): string[] {
  if (typeof command !== "string" || command.trim() === "") return [];
  const ctx: AnalyzerContext = { targets: new Set(), branchSwitches: new Set() };
  try {
    const env = new Map<string, string | null>();
    const home = process.env.HOME;
    if (home !== undefined) env.set("HOME", home);
    analyzeCommand(command, cwd, env, ctx);
  } catch {
    return [];
  }
  return [...(ctx.branchSwitches ?? [])].filter((base) => base !== "");
}

/**
 * Canonical checkout bases whose paths this bash command provably restores with
 * `git checkout <ref> -- <path>...` (a write target, never a branch switch). Bases that
 * cannot be resolved statically are omitted.
 */
export function bashCheckoutRestoreTargets(command: string, cwd: string = process.cwd()): string[] {
  if (typeof command !== "string" || command.trim() === "") return [];
  const ctx: AnalyzerContext = { targets: new Set(), checkoutRestoreTargets: new Set() };
  try {
    const env = new Map<string, string | null>();
    const home = process.env.HOME;
    if (home !== undefined) env.set("HOME", home);
    analyzeCommand(command, cwd, env, ctx);
  } catch {
    return [];
  }
  return [...(ctx.checkoutRestoreTargets ?? [])];
}
