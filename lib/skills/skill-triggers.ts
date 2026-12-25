/**
 * Skill trigger manifests and the in-session trigger state.
 *
 * Pure and Pi-independent: a skill may ship `hooks/triggers.json` next to its `SKILL.md`; the
 * manifest declares rules that fire when the user prompt, a bash command, or a read/write/edit
 * path matches. Session state settles each skill at most once so a reminder is shown only once.
 * Every exported function is defensive and never throws.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";

/** Directory inside a skill folder that may carry a trigger manifest. */
export const MANIFEST_DIR = "hooks";
/** Manifest file name inside {@link MANIFEST_DIR}. */
export const MANIFEST_NAME = "triggers.json";
/** Rule phase used before a tool call runs. */
export const WHEN_BEFORE = "before";
/** Rule phase used after a tool call ran. */
export const WHEN_AFTER = "after";

/** Tool kinds a trigger rule can target, in declaration order. */
export const KINDS = ["bash", "read", "write", "edit"] as const;
/** Tool kinds matched against file paths (everything except `bash`). */
export const PATH_KINDS = ["read", "write", "edit"] as const;

export type TriggerKind = (typeof KINDS)[number];
export type PathKind = (typeof PATH_KINDS)[number];
export type TriggerWhen = typeof WHEN_BEFORE | typeof WHEN_AFTER;

/** One trigger rule: match strings that fire in the given phase. */
export interface TriggerRule {
  when: TriggerWhen;
  match: string[];
}

/** A parsed `triggers.json` manifest. */
export interface TriggerManifest {
  /** Hooks enabled by default; omitted means true. */
  enabled?: boolean;
  bash: TriggerRule[];
  read: TriggerRule[];
  write: TriggerRule[];
  edit: TriggerRule[];
  prompt: string[];
  readFirst: string[];
}

/** The host-loaded skill shape the trigger index is built from. */
export interface SkillEntry {
  name: string;
  filePath: string;
  baseDir: string;
  disableModelInvocation?: boolean;
}

/** One indexed tool rule: phase plus the (possibly folded) fragments to match. */
export interface IndexedRule {
  when: TriggerWhen;
  fragments: string[];
}

/** A skill prepared for matching: folded bash/prompt fragments, raw path fragments. */
export interface IndexedSkill {
  name: string;
  path: string;
  absPath: string;
  bash: IndexedRule[];
  read: IndexedRule[];
  write: IndexedRule[];
  edit: IndexedRule[];
  prompt: string[];
  /** Raw tool names a call may not reach until this skill was read. */
  readFirst: string[];
}

/** Alias kept for callers that think in terms of index entries. */
export type SkillTriggerEntry = IndexedSkill;

/** A reminder candidate produced when a trigger settles a skill. */
export type SkillReminder = Pick<IndexedSkill, "name" | "path"> & { absPath?: string };

/** In-session trigger state: pending skills, settled names, and every name ever seen. */
export interface TriggerSession {
  pending: Map<string, IndexedSkill>;
  settled: Set<string>;
  known: Set<string>;
}

export interface BuildTriggerIndexOptions {
  /**
   * Skill-name → manifest map. When supplied (even empty), no skill folder is read: each skill
   * takes its manifest from the map by name and absent/null means no triggers.
   */
  manifests?:
    | Record<string, TriggerManifest | null | undefined>
    | Map<string, TriggerManifest | null | undefined>;
  /** Reads a manifest file; defaults to {@link readManifestDefault}. */
  readManifest?: (file: string) => string | null;
}

export type SetSkillsOptions = BuildTriggerIndexOptions;

const MAX_MANIFEST_BYTES = 16 * 1024;
const WORD_CHAR = /[\p{L}\p{N}_-]/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Fold text for insensitive matching: lowercase, strip accents (NFD + combining marks),
 * collapse whitespace runs to one space, and trim the edges.
 */
export function foldText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** The manifest file inside a skill base directory. */
export function manifestFileIn(baseDir: string): string {
  return path.join(baseDir, MANIFEST_DIR, MANIFEST_NAME);
}

/**
 * Read a bounded text file through one open descriptor: the file must be a regular file, it is
 * opened non-blocking, and at most `maxBytes` bytes are accepted. Returns null on any failure
 * and never throws.
 */
export function readBoundedTextFile(file: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    if (!isNonEmptyString(file)) return null;
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size > maxBytes) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.alloc(Math.min(maxBytes, 8192));
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, total);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buffer.subarray(0, read)));
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Closing is best-effort; the read result (or failure) already stands.
      }
    }
  }
}

/** Read a skill manifest text: regular file only, non-blocking, at most 16 KiB. Never throws. */
export function readManifestDefault(file: string): string | null {
  return readBoundedTextFile(file, MAX_MANIFEST_BYTES);
}

/** A manifest with no rules at all. */
export function emptyManifest(): TriggerManifest {
  return { bash: [], read: [], write: [], edit: [], prompt: [], readFirst: [] };
}

function parseToolRules(value: unknown): TriggerRule[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const rules: TriggerRule[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      rules.push({ when: WHEN_AFTER, match: [entry] });
      continue;
    }
    if (!isPlainObject(entry)) return null;
    for (const key of Object.keys(entry)) {
      if (key !== "match" && key !== "when") return null;
    }
    if (!isStringArray(entry.match)) return null;
    const when = entry.when;
    if (when !== undefined && when !== WHEN_BEFORE && when !== WHEN_AFTER) return null;
    rules.push({ when: (when as TriggerWhen | undefined) ?? WHEN_AFTER, match: [...entry.match] });
  }
  return rules;
}

const CANONICAL_HOOK_KEYS = new Set<string>([
  "enabled",
  "prompt",
  "pretool",
  "posttool",
  "readFirst",
]);

/** One canonical `pretool`/`posttool` phase: tool kind → match strings. */
function parseCanonicalPhase(value: unknown): Partial<Record<TriggerKind, string[]>> | null {
  if (value === undefined) return {};
  if (!isPlainObject(value)) return null;
  const phase: Partial<Record<TriggerKind, string[]>> = {};
  for (const key of Object.keys(value)) {
    if (!(KINDS as readonly string[]).includes(key)) return null;
    const list = (value as Record<string, unknown>)[key];
    if (!isStringArray(list)) return null;
    phase[key as TriggerKind] = [...list];
  }
  return phase;
}

/**
 * Canonical complete hooks object, identical in shape to the registry entry's `hooks`:
 * `{ enabled?, prompt, pretool, posttool, readFirst? }` (phases keyed by tool kind → match strings).
 */
function parseCanonicalManifestObject(document: Record<string, unknown>): TriggerManifest | null {
  for (const key of Object.keys(document)) {
    if (!CANONICAL_HOOK_KEYS.has(key)) return null;
  }
  const manifest = emptyManifest();
  if (document.enabled !== undefined) {
    if (typeof document.enabled !== "boolean") return null;
    manifest.enabled = document.enabled;
  }
  const prompt = document.prompt;
  if (prompt !== undefined) {
    if (!isStringArray(prompt)) return null;
    manifest.prompt = [...prompt];
  }
  const readFirst = document.readFirst;
  if (readFirst !== undefined) {
    if (!isStringArray(readFirst) || readFirst.some((name) => name.trim().length === 0)) {
      return null;
    }
    manifest.readFirst = [...readFirst];
  }
  const pretool = parseCanonicalPhase(document.pretool);
  const posttool = parseCanonicalPhase(document.posttool);
  if (pretool === null || posttool === null) return null;
  for (const kind of KINDS) {
    const before = pretool[kind] ?? [];
    const after = posttool[kind] ?? [];
    const rules: TriggerRule[] = [];
    if (before.length > 0) rules.push({ when: WHEN_BEFORE, match: [...before] });
    if (after.length > 0) rules.push({ when: WHEN_AFTER, match: [...after] });
    manifest[kind] = rules;
  }
  return manifest;
}

/**
 * Strictly parse an already-decoded manifest document. The canonical shape is the complete hooks
 * object (`enabled`, `prompt`, `pretool`, `posttool`); the legacy flat tool-rule shape
 * (`bash`/`read`/`write`/`edit` plus `prompt`) stays readable for older skills. An unknown key,
 * a wrongly typed list, or an invalid `when` rejects the WHOLE document (returns null).
 */
export function parseManifestObject(document: unknown): TriggerManifest | null {
  try {
    if (!isPlainObject(document)) return null;
    const keys = Object.keys(document);
    if (
      keys.some(
        (key) =>
          key === "pretool" || key === "posttool" || key === "enabled" || key === "readFirst",
      )
    ) {
      return parseCanonicalManifestObject(document);
    }
    const allowed = new Set<string>([...KINDS, "prompt"]);
    for (const key of keys) {
      if (!allowed.has(key)) return null;
    }
    const manifest = emptyManifest();
    for (const kind of KINDS) {
      const rules = parseToolRules(document[kind]);
      if (rules === null) return null;
      manifest[kind] = rules;
    }
    const prompt = document.prompt;
    if (prompt !== undefined) {
      if (!isStringArray(prompt)) return null;
      manifest.prompt = [...prompt];
    }
    return manifest;
  } catch {
    return null;
  }
}

/** Parse manifest text; invalid JSON or a rejected document yields null. Never throws. */
export function parseTriggersManifest(text: string | null | undefined): TriggerManifest | null {
  try {
    if (typeof text !== "string" || text.trim().length === 0) return null;
    return parseManifestObject(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

function manifestFor(skill: SkillEntry, options: BuildTriggerIndexOptions): TriggerManifest {
  try {
    if (options.manifests !== undefined) {
      const fromMap =
        options.manifests instanceof Map
          ? options.manifests.get(skill.name)
          : Object.hasOwn(options.manifests, skill.name)
            ? (options.manifests as Record<string, TriggerManifest | null | undefined>)[skill.name]
            : undefined;
      return fromMap ?? emptyManifest();
    }
    const read = options.readManifest ?? readManifestDefault;
    const text = read(manifestFileIn(skill.baseDir));
    return parseTriggersManifest(text) ?? emptyManifest();
  } catch {
    return emptyManifest();
  }
}

/** Glob tokens per indexed path rule, computed once at index time (parallel to `fragments`). */
const ruleGlobTokens = new WeakMap<IndexedRule, GlobToken[][]>();

function indexRules(rules: TriggerRule[], fold: boolean): IndexedRule[] {
  return rules.map((rule) => {
    const indexed: IndexedRule = {
      when: rule.when === WHEN_BEFORE ? WHEN_BEFORE : WHEN_AFTER,
      fragments: fold ? rule.match.map((fragment) => foldText(fragment)) : [...rule.match],
    };
    if (!fold)
      ruleGlobTokens.set(
        indexed,
        indexed.fragments.map((fragment) => tokenizeGlob(fragment)),
      );
    return indexed;
  });
}

/** Pre-tokenized glob patterns for a path rule, tokenizing lazily only for hand-built rules. */
function globTokensFor(rule: IndexedRule): GlobToken[][] {
  let tokens = ruleGlobTokens.get(rule);
  if (tokens === undefined) {
    tokens = rule.fragments.map((fragment) => tokenizeGlob(fragment));
    ruleGlobTokens.set(rule, tokens);
  }
  return tokens;
}

function isUsableSkill(skill: unknown): skill is SkillEntry {
  return (
    isPlainObject(skill) &&
    isNonEmptyString(skill.name) &&
    isNonEmptyString(skill.filePath) &&
    isNonEmptyString(skill.baseDir) &&
    skill.disableModelInvocation !== true
  );
}

/**
 * Build the trigger index for host-loaded skills, preserving input order and skipping skills
 * missing name/filePath/baseDir or with `disableModelInvocation === true`. Duplicate names keep
 * the first entry. Bash fragments and prompt phrases are folded; path fragments stay raw.
 */
export function buildTriggerIndex(
  skills: readonly SkillEntry[],
  options: BuildTriggerIndexOptions = {},
): IndexedSkill[] {
  const indexed: IndexedSkill[] = [];
  try {
    if (!Array.isArray(skills)) return indexed;
    const seen = new Set<string>();
    for (const skill of skills) {
      if (!isUsableSkill(skill)) continue;
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      const manifest = manifestFor(skill, options);
      indexed.push({
        name: skill.name,
        path: skill.filePath,
        absPath: path.resolve(skill.baseDir, skill.filePath),
        bash: indexRules(manifest.bash, true),
        read: indexRules(manifest.read, false),
        write: indexRules(manifest.write, false),
        edit: indexRules(manifest.edit, false),
        prompt: manifest.prompt.map((phrase) => foldText(phrase)),
        readFirst: [...(manifest.readFirst ?? [])],
      });
    }
  } catch {
    // Return whatever was indexed before the failure; indexing never throws.
  }
  return indexed;
}

/** Create empty trigger session state. */
export function createTriggerSession(): TriggerSession {
  return { pending: new Map(), settled: new Set(), known: new Set() };
}

function hasTriggers(entry: IndexedSkill): boolean {
  const toolHas = (rules: IndexedRule[]): boolean =>
    rules.some((rule) => rule.fragments.some((fragment) => fragment.trim().length > 0));
  return (
    toolHas(entry.bash) ||
    toolHas(entry.read) ||
    toolHas(entry.write) ||
    toolHas(entry.edit) ||
    entry.prompt.some((phrase) => phrase.trim().length > 0) ||
    (entry.readFirst ?? []).some((name) => name.trim().length > 0)
  );
}

/**
 * Pending skills whose `readFirst` names `toolName` (exact match). Does NOT settle them:
 * every matching call is refused again until the skill is read. Never throws.
 */
export function noteReadFirstCall(session: TriggerSession, toolName: string): IndexedSkill[] {
  const matched: IndexedSkill[] = [];
  try {
    if (!session?.pending || typeof toolName !== "string" || toolName.length === 0) return matched;
    for (const entry of session.pending.values()) {
      if ((entry.readFirst ?? []).includes(toolName)) matched.push(entry);
    }
  } catch {
    return [];
  }
  return matched;
}

/** Skills whose name the session has not seen yet, in input order. Never throws. */
export function freshSkills(session: TriggerSession, skills: readonly SkillEntry[]): SkillEntry[] {
  try {
    if (!session?.known || !Array.isArray(skills)) return [];
    return skills.filter(
      (skill) =>
        isPlainObject(skill) && isNonEmptyString(skill.name) && !session.known.has(skill.name),
    );
  } catch {
    return [];
  }
}

/**
 * Register fresh skills in the session: build their index, add trigger-bearing skills that are
 * not settled to `pending`, and mark every fresh name known (even skipped ones, so they are not
 * reconsidered). Returns the added skill names. Never throws.
 */
export function setSkills(
  session: TriggerSession,
  skills: readonly SkillEntry[],
  options: BuildTriggerIndexOptions = {},
): string[] {
  const added: string[] = [];
  let fresh: SkillEntry[] = [];
  try {
    if (!session?.pending || !session.settled || !session.known) return added;
    fresh = freshSkills(session, skills);
    const indexed = buildTriggerIndex(fresh, options);
    for (const entry of indexed) {
      if (session.settled.has(entry.name)) continue;
      if (session.pending.has(entry.name)) continue;
      if (!hasTriggers(entry)) continue;
      session.pending.set(entry.name, entry);
      added.push(entry.name);
    }
  } catch {
    // Fall through: still mark what we saw known below so state stays consistent.
  }
  try {
    for (const skill of fresh) session.known.add(skill.name);
  } catch {
    // A malformed session cannot be repaired here; reporting added names is enough.
  }
  return added;
}

function settle(session: TriggerSession, entry: IndexedSkill, into: IndexedSkill[]): void {
  session.pending.delete(entry.name);
  session.settled.add(entry.name);
  into.push(entry);
}

function expandTilde(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) return path.join(homedir(), filePath.slice(2));
  return filePath;
}

function resolveLexical(inputPath: string, cwd?: string): string {
  const expanded = expandTilde(inputPath);
  return path.resolve(cwd ?? process.cwd(), expanded);
}

/**
 * Settle pending skills whose `SKILL.md` was read at `readPath` (lexical comparison against
 * each entry's absolute path, leading `~` expanded). Returns whether anything was read and the
 * settled entries. Never throws.
 */
export function noteSkillRead(
  session: TriggerSession,
  readPath: string,
  cwd?: string,
): { read: boolean; skills: IndexedSkill[] } {
  const skills: IndexedSkill[] = [];
  try {
    if (!session?.pending || !isNonEmptyString(readPath)) return { read: false, skills };
    const resolved = resolveLexical(readPath, cwd);
    for (const entry of [...session.pending.values()]) {
      if (path.resolve(entry.absPath) === resolved) settle(session, entry, skills);
    }
  } catch {
    return { read: false, skills: [] };
  }
  return { read: skills.length > 0, skills };
}

/**
 * Settle pending skills explicitly invoked as `/skill:<name>` in user input. This is silent:
 * the host loads the skill itself, so no reminder is needed. Returns the settled entries.
 * Never throws.
 */
export function noteUserInput(session: TriggerSession, text: string): IndexedSkill[] {
  const settledEntries: IndexedSkill[] = [];
  try {
    if (!session?.pending || typeof text !== "string" || text.length === 0) return settledEntries;
    for (const entry of [...session.pending.values()]) {
      const needle = `/skill:${entry.name}`;
      let from = 0;
      let found = false;
      for (;;) {
        const at = text.indexOf(needle, from);
        if (at < 0) break;
        const next = text[at + needle.length];
        if (next === undefined || !WORD_CHAR.test(next)) {
          found = true;
          break;
        }
        from = at + needle.length;
      }
      if (found) settle(session, entry, settledEntries);
    }
  } catch {
    return [];
  }
  return settledEntries;
}

function promptMatches(foldedText: string, phrase: string): boolean {
  // `phrase` arrives already folded from index time; the text is folded once per call.

  if (phrase.length === 0 || foldedText.length === 0) return false;
  let from = 0;
  for (;;) {
    const at = foldedText.indexOf(phrase, from);
    if (at < 0) return false;
    const before = at > 0 ? foldedText[at - 1] : undefined;
    const end = at + phrase.length;
    const after = end < foldedText.length ? foldedText[end] : undefined;
    const beforeOk = before === undefined || !WORD_CHAR.test(before);
    const afterOk = after === undefined || !WORD_CHAR.test(after);
    if (beforeOk && afterOk) return true;
    from = at + 1;
  }
}

/** Settle every pending skill whose prompt phrase matches the folded user text. Never throws. */
export function notePrompt(session: TriggerSession, text: string): IndexedSkill[] {
  const settledEntries: IndexedSkill[] = [];
  try {
    if (!session?.pending || typeof text !== "string") return settledEntries;
    const folded = foldText(text);
    if (folded.length === 0) return settledEntries;
    for (const entry of [...session.pending.values()]) {
      if (entry.prompt.some((phrase) => promptMatches(folded, phrase))) {
        settle(session, entry, settledEntries);
      }
    }
  } catch {
    return [];
  }
  return settledEntries;
}

function bashMatches(entry: IndexedSkill, foldedCommand: string, when: TriggerWhen): boolean {
  // Fragments arrive already folded from index time; the command is folded once per call.
  return entry.bash.some(
    (rule) =>
      rule.when === when &&
      rule.fragments.some((fragment) => fragment.length > 0 && foldedCommand.includes(fragment)),
  );
}

/**
 * Before-phase bash check. Settles every matching pending skill so one blocking
 * reminder names all of them together. Returns the settled entries. Never throws.
 */
export function noteBashCall(session: TriggerSession, command: string): IndexedSkill[] {
  const settledEntries: IndexedSkill[] = [];
  try {
    if (!session?.pending || typeof command !== "string") return settledEntries;
    const folded = foldText(command);
    if (folded.length === 0) return settledEntries;
    for (const entry of [...session.pending.values()]) {
      if (bashMatches(entry, folded, WHEN_BEFORE)) {
        settle(session, entry, settledEntries);
      }
    }
  } catch {
    return [];
  }
  return settledEntries;
}

/** After-phase bash check: settles every matching pending skill. Never throws. */
export function noteBashCommand(session: TriggerSession, command: string): IndexedSkill[] {
  const settledEntries: IndexedSkill[] = [];
  try {
    if (!session?.pending || typeof command !== "string") return settledEntries;
    const folded = foldText(command);
    if (folded.length === 0) return settledEntries;
    for (const entry of [...session.pending.values()]) {
      if (bashMatches(entry, folded, WHEN_AFTER)) settle(session, entry, settledEntries);
    }
  } catch {
    return [];
  }
  return settledEntries;
}

type GlobToken =
  | { type: "starstar" }
  | { type: "star" }
  | { type: "question" }
  | { type: "char"; value: string };

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i] as string;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        tokens.push({ type: "starstar" });
        i += 2;
      } else {
        tokens.push({ type: "star" });
        i += 1;
      }
    } else if (ch === "?") {
      tokens.push({ type: "question" });
      i += 1;
    } else {
      tokens.push({ type: "char", value: ch });
      i += 1;
    }
  }
  return tokens;
}

/**
 * Glob match supporting only `**`, `*`, and `?`, implemented as a memoized walk over pattern
 * tokens and target characters (never a regex). `**` crosses `/`; `*` and `?` do not. A
 * double-star slash prefix may also match zero characters so such a pattern matches a bare name.
 */
export function globMatches(pattern: string, target: string): boolean {
  try {
    if (typeof pattern !== "string" || typeof target !== "string") return false;
    return globMatchesTokens(tokenizeGlob(pattern), target);
  } catch {
    return false;
  }
}

function globMatchesTokens(tokens: readonly GlobToken[], target: string): boolean {
  try {
    const memo = new Map<string, boolean>();
    const walk = (ti: number, si: number): boolean => {
      const key = `${ti}:${si}`;
      const cached = memo.get(key);
      if (cached !== undefined) return cached;
      let result: boolean;
      const token = tokens[ti] as GlobToken | undefined;
      if (token === undefined) {
        result = si === target.length;
      } else if (token.type === "starstar") {
        result = walk(ti + 1, si);
        if (!result) {
          const next = tokens[ti + 1] as GlobToken | undefined;
          if (next?.type === "char" && next.value === "/") result = walk(ti + 2, si);
        }
        if (!result && si < target.length) result = walk(ti, si + 1);
      } else if (token.type === "star") {
        result = walk(ti + 1, si);
        if (!result && si < target.length && target[si] !== "/") result = walk(ti, si + 1);
      } else if (token.type === "question") {
        result = si < target.length && target[si] !== "/" && walk(ti + 1, si + 1);
      } else {
        result = si < target.length && target[si] === token.value && walk(ti + 1, si + 1);
      }
      memo.set(key, result);
      return result;
    };
    return walk(0, 0);
  } catch {
    return false;
  }
}

function pathCandidates(inputPath: string, cwd: string): string[] {
  const absolute = resolveLexical(inputPath, cwd);
  const candidates = new Set<string>([absolute]);
  try {
    candidates.add(path.relative(path.resolve(cwd), absolute));
  } catch {
    // Relative form is a bonus candidate.
  }
  for (let i = 0; i < absolute.length; i += 1) {
    if (absolute[i] === "/") candidates.add(absolute.slice(i));
  }
  return [...candidates].filter((candidate) => candidate.length > 0);
}

function toolMatches(
  entry: IndexedSkill,
  tool: string,
  candidates: string[],
  when: TriggerWhen,
): boolean {
  if (!PATH_KINDS.includes(tool as PathKind)) return false;
  const rules = entry[tool as PathKind];
  return rules.some((rule) => {
    if (rule.when !== when) return false;
    const tokens = globTokensFor(rule);
    return tokens.some(
      (patternTokens, fragmentIndex) =>
        (rule.fragments[fragmentIndex] ?? "").length > 0 &&
        candidates.some((candidate) => globMatchesTokens(patternTokens, candidate)),
    );
  });
}

/**
 * Before-phase path check for `read`/`write`/`edit`. Settles every matching pending skill so one
 * blocking reminder names all of them together. The input path is matched (as a glob) against
 * its absolute form, its cwd-relative form, and every suffix of the absolute path starting at
 * `/`. Never throws.
 */
export function noteToolCall(
  session: TriggerSession,
  tool: string,
  inputPath: string,
  cwd: string,
): IndexedSkill[] {
  const settledEntries: IndexedSkill[] = [];
  try {
    if (!session?.pending || !isNonEmptyString(inputPath)) return settledEntries;
    if (!PATH_KINDS.includes(tool as PathKind)) return settledEntries;
    const candidates = pathCandidates(inputPath, cwd ?? process.cwd());
    for (const entry of [...session.pending.values()]) {
      if (toolMatches(entry, tool, candidates, WHEN_BEFORE)) {
        settle(session, entry, settledEntries);
      }
    }
  } catch {
    return [];
  }
  return settledEntries;
}

/** After-phase path check: settles every matching pending skill. Never throws. */
export function noteToolResult(
  session: TriggerSession,
  tool: string,
  inputPath: string,
  cwd: string,
): IndexedSkill[] {
  const settledEntries: IndexedSkill[] = [];
  try {
    if (!session?.pending || !isNonEmptyString(inputPath)) return settledEntries;
    if (!PATH_KINDS.includes(tool as PathKind)) return settledEntries;
    const candidates = pathCandidates(inputPath, cwd ?? process.cwd());
    for (const entry of [...session.pending.values()]) {
      if (toolMatches(entry, tool, candidates, WHEN_AFTER)) settle(session, entry, settledEntries);
    }
  } catch {
    return [];
  }
  return settledEntries;
}

/**
 * Render settled entries as the single reminder sentence. One skill reads
 * `Read and follow the skill \`<name>\`: \`<path>\``; several read
 * `Read and follow the skills \`<a>\`, \`<b>\`: \`<p1>\`, \`<p2>\``. The absolute path is
 * preferred when present so the reader can locate the file. Empty input yields "".
 */
export function reminderText(reminders: readonly SkillReminder[]): string {
  try {
    if (!Array.isArray(reminders)) return "";
    const usable = reminders.filter(
      (entry): entry is SkillReminder =>
        isPlainObject(entry) &&
        isNonEmptyString(entry.name) &&
        isNonEmptyString(entry.path ?? entry.absPath),
    );
    if (usable.length === 0) return "";
    const names = usable.map((entry) => `\`${entry.name}\``).join(", ");
    const paths = usable
      .map((entry) => `\`${isNonEmptyString(entry.absPath) ? entry.absPath : entry.path}\``)
      .join(", ");
    return usable.length === 1
      ? `Read and follow the skill ${names}: ${paths}`
      : `Read and follow the skills ${names}: ${paths}`;
  } catch {
    return "";
  }
}
