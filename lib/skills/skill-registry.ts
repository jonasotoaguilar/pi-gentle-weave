/**
 * The skill registry at `~/.pi/skills/skills.json`.
 *
 * Documents are keyed by the skill's absolute `SKILL.md` path, so two same-name skills can
 * coexist. The registry is append-only: a skill that is no longer detected stays with
 * `available: false`; `available` is automatic (host-loaded only) and never user toggled,
 * `enabled` disables the whole skill (consumed by the wiring), and `hooks.enabled`
 * disables only that skill's hooks. Project skills (`<cwd>/.pi/skills` and
 * `<cwd>/.agents/skills`) live in the project's own registry. Updates are additive unions:
 * user hooks, unknown keys, and disabled values survive with no duplicates; an invalid JSON
 * document is left byte-untouched. Pure and Pi-independent; every function never throws.
 */

import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { SkillEntry, TriggerKind, TriggerManifest, TriggerWhen } from "./skill-triggers.ts";
import {
  emptyManifest,
  KINDS,
  manifestFileIn,
  parseTriggersManifest,
  readBoundedTextFile,
  readManifestDefault,
} from "./skill-triggers.ts";

/** Environment variable overriding the global registry file location. */
export const SKILLS_FILE_ENV = "PI_WORKSPACES_SKILLS_FILE";

const MAX_REGISTRY_BYTES = 256 * 1024;
const MAX_SKILL_FILE_BYTES = 64 * 1024;
type ToolKind = TriggerKind;

/** Where a skill belongs: the project's own registry, or the global one. */
export type SkillScope = "global" | "project";

/** The nested hook rules of one registry entry. */
export interface SkillHooksEntry {
  enabled: boolean;
  prompt: string[];
  pretool: Partial<Record<TriggerKind, string[]>>;
  posttool: Partial<Record<TriggerKind, string[]>>;
  readFirst: string[];
}

/** A well-formed registry entry written by this module. */
export interface SkillRegistryEntry {
  name: string;
  enabled: boolean;
  available: boolean;
  path: string;
  hooks: SkillHooksEntry;
}

/** A registry document: absolute resolved `SKILL.md` path → entry (or a preserved user value). */
export type SkillRegistryDocument = Record<string, unknown>;

export interface SkillRegistryFileOptions {
  /** Explicit registry file; wins over the environment override. */
  file?: string;
}

export interface DiscoverSkillEntriesInput {
  cwd: string;
  roots?: { project?: readonly string[]; global?: readonly string[] };
  home?: string;
}

export interface UpdateSkillRegistriesInput {
  cwd: string;
  loadedSkills: readonly SkillEntry[] | unknown;
  globalFile?: string;
  projectFile?: string;
  /** Legacy catalog migration source; `null` disables migration (tests). Defaults to {@link legacyCatalogFile}. */
  legacyFile?: string | null;
  roots?: { project?: readonly string[]; global?: readonly string[] };
  home?: string;
  /** Name → manifest map; when supplied, no skill folder is read for that name's manifest. */
  manifests?:
    | Record<string, TriggerManifest | null | undefined>
    | Map<string, TriggerManifest | null | undefined>;
  /** Reads a registry (or legacy) file by path; defaults to {@link readRegistryText}. */
  read?: (file: string) => string | null;
  /** Writes a registry file; defaults to {@link writeRegistryFile}. */
  write?: (file: string, text: string) => boolean;
  /** Reads a manifest file by path; defaults to {@link readManifestDefault}. */
  readManifest?: (file: string) => string | null;
}

export interface SkillRegistryUpdate {
  /** The updated global document, or null when the existing global file was invalid (left untouched). */
  global: SkillRegistryDocument | null;
  /** The updated project document ({} when none exists), or null when the existing project file was invalid. */
  project: SkillRegistryDocument | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

/** Pi's agent config directory override; Gentle Shell points it at its isolated home (`~/.gentle-shell/agent`). */
const PI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/**
 * Pi's config root for this session: the parent of `PI_CODING_AGENT_DIR` when it sits inside a
 * dot-directory (`~/.pi/agent` in a normal install, `~/.gentle-shell/agent` in Gentle Shell's
 * isolated home), otherwise `~/.pi`. Its basename also names the project config directory.
 */
function piConfigRoot(): string {
  try {
    const agentDir = process.env[PI_AGENT_DIR_ENV];
    if (typeof agentDir === "string" && agentDir.trim().length > 0) {
      const parent = path.dirname(path.resolve(agentDir.trim()));
      if (path.basename(parent).startsWith(".")) return parent;
    }
  } catch {
    // Fall through to the default config root.
  }
  return path.join(homedir(), ".pi");
}

/**
 * Resolve the global registry file: explicit option → `PI_WORKSPACES_SKILLS_FILE` (trimmed) →
 * `<config root>/skills/skills.json`, where the config root is `~/.pi` or the isolated home
 * Gentle Shell gives Pi (`~/.gentle-shell`).
 */
export function globalRegistryFile(options: SkillRegistryFileOptions = {}): string {
  try {
    if (typeof options?.file === "string" && options.file.trim().length > 0) {
      return options.file.trim();
    }
  } catch {
    // Fall through to the environment/default resolution.
  }
  try {
    const fromEnv = process.env[SKILLS_FILE_ENV];
    if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv.trim();
  } catch {
    // Fall through to the default location.
  }
  return path.join(piConfigRoot(), "skills", "skills.json");
}

/** Resolve the project registry file: `<cwd>/<config dir>/skills/skills.json` (`.pi`, or `.gentle-shell` under Gentle Shell). */
export function projectRegistryFile(cwd: string): string {
  return path.resolve(cwd, path.basename(piConfigRoot()), "skills", "skills.json");
}

/** The legacy catalog at `~/.agents/hooks.json`: read-only migration source, never written. */
export function legacyCatalogFile(): string {
  return path.join(homedir(), ".agents", "hooks.json");
}

/** Read a registry file: regular file only, non-blocking, at most 256 KiB. Never throws. */
export function readRegistryText(file: string): string | null {
  return readBoundedTextFile(file, MAX_REGISTRY_BYTES);
}

/** Parse registry text; only a valid JSON plain object is a document, everything else is null. */
export function parseRegistry(text: string | null | undefined): SkillRegistryDocument | null {
  try {
    if (typeof text !== "string") return null;
    const parsed = JSON.parse(text) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Format a registry document as 2-space JSON with a trailing newline. */
export function formatRegistry(doc: SkillRegistryDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Write registry text atomically: create the parent directory, write a temp file in it, then
 * rename over the target. The temp file is cleaned up on failure. Returns success; never throws.
 */
export function writeRegistryFile(file: string, text: string): boolean {
  let tempFile: string | undefined;
  try {
    if (!isNonEmptyString(file) || typeof text !== "string") return false;
    const dir = path.dirname(file);
    mkdirSync(dir, { recursive: true });
    tempFile = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${randomUUID()}`);
    writeFileSync(tempFile, text, { flag: "wx" });
    renameSync(tempFile, file);
    tempFile = undefined;
    return true;
  } catch {
    if (tempFile !== undefined) {
      try {
        unlinkSync(tempFile);
      } catch {
        // Best-effort cleanup only.
      }
    }
    return false;
  }
}

/** Whether `resolved` is strictly inside directory `root`. */
function isInsideDir(root: string, resolved: string): boolean {
  const rel = path.relative(root, resolved);
  return (
    rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

/** `"project"` iff the resolved path is inside `<cwd>/.pi/skills` or `<cwd>/.agents/skills`, else `"global"`. */
export function classifyScope(filePath: string, cwd: string): SkillScope {
  try {
    if (!isNonEmptyString(filePath)) return "global";
    const base = path.resolve(isNonEmptyString(cwd) ? cwd : process.cwd());
    const resolved = path.resolve(base, filePath);
    if (isInsideDir(path.join(base, ".pi", "skills"), resolved)) return "project";
    if (isInsideDir(path.join(base, ".agents", "skills"), resolved)) return "project";
    return "global";
  } catch {
    return "global";
  }
}

/** Whether a raw value is a well-formed registry entry (plain object, non-empty `name` and `path`). */
function isWellFormedEntry(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && isNonEmptyString(value.name) && isNonEmptyString(value.path);
}

function normalizePhase(value: unknown): Partial<Record<ToolKind, string[]>> {
  const phase: Partial<Record<ToolKind, string[]>> = {};
  if (!isPlainObject(value)) return phase;
  for (const kind of KINDS) {
    const list = value[kind];
    if (isStringArray(list)) phase[kind] = [...list];
  }
  return phase;
}

function emptyHooks(): SkillHooksEntry {
  return { enabled: true, prompt: [], pretool: {}, posttool: {}, readFirst: [] };
}

/**
 * Normalize a raw value into a registry entry, or null when malformed (not a plain object, or
 * missing a non-empty string `name`/`path`). Tolerated defects default: `enabled` non-boolean →
 * true, `available` non-boolean → false, hooks malformed → empty defaults (nothing invalid is
 * preserved; unknown tool keys are dropped).
 */
function normalizeEntry(value: unknown): SkillRegistryEntry | null {
  try {
    if (!isWellFormedEntry(value)) return null;
    const hooks = emptyHooks();
    if (isPlainObject(value.hooks)) {
      hooks.enabled = typeof value.hooks.enabled === "boolean" ? value.hooks.enabled : true;
      hooks.prompt = isStringArray(value.hooks.prompt) ? [...value.hooks.prompt] : [];
      hooks.readFirst = isStringArray(value.hooks.readFirst) ? [...value.hooks.readFirst] : [];
      hooks.pretool = normalizePhase(value.hooks.pretool);
      hooks.posttool = normalizePhase(value.hooks.posttool);
    }
    return {
      name: value.name as string,
      enabled: typeof value.enabled === "boolean" ? value.enabled : true,
      available: typeof value.available === "boolean" ? value.available : false,
      path: value.path as string,
      hooks,
    };
  } catch {
    return null;
  }
}

/** The well-formed entries of a document, in document order. Malformed entries are skipped. */
export function listRegistryEntries(
  doc: SkillRegistryDocument | null | undefined,
): SkillRegistryEntry[] {
  const entries: SkillRegistryEntry[] = [];
  try {
    if (!isPlainObject(doc)) return entries;
    for (const value of Object.values(doc)) {
      const entry = normalizeEntry(value);
      if (entry !== null) entries.push(entry);
    }
  } catch {
    return entries;
  }
  return entries;
}

/** The well-formed entry stored under the key `path.resolve(filePath)`, or null. */
export function entryForPath(
  doc: SkillRegistryDocument | null | undefined,
  filePath: string,
): SkillRegistryEntry | null {
  try {
    if (!isPlainObject(doc) || !isNonEmptyString(filePath)) return null;
    const key = path.resolve(filePath);
    if (!Object.hasOwn(doc, key)) return null;
    return normalizeEntry(doc[key]);
  } catch {
    return null;
  }
}

/**
 * Whether the skill at `filePath` is effectively enabled across the given documents:
 * documents apply in order, so a later document holding a boolean `enabled` for the resolved
 * path wins over earlier ones — with `[global, project]` the project override governs. A
 * non-boolean or missing value never overrides an earlier boolean; with no boolean anywhere
 * the skill defaults to enabled. Invalid or missing documents never disable anything.
 */
export function isSkillEnabled(
  documents: readonly (SkillRegistryDocument | null | undefined)[],
  filePath: string,
): boolean {
  try {
    if (!Array.isArray(documents) || !isNonEmptyString(filePath)) return true;
    const key = path.resolve(filePath);
    let enabled = true;
    for (const doc of documents) {
      if (!isPlainObject(doc) || !Object.hasOwn(doc, key)) continue;
      const entry = doc[key];
      if (isPlainObject(entry) && typeof entry.enabled === "boolean") enabled = entry.enabled;
    }
    return enabled;
  } catch {
    return true;
  }
}

/**
 * Whether the skill at `filePath` has effectively enabled hooks across the given documents:
 * documents apply in order, so a later document holding a boolean `hooks.enabled` for the
 * resolved path wins over earlier ones — with `[global, project]` a bare project hooks override
 * (`{ name, path, hooks: { enabled } }`, no `available`) governs this cwd while the owning entry
 * stays the candidate for its rules. A non-boolean or missing value never overrides an earlier
 * boolean; with no boolean anywhere hooks default to enabled. The raw documents are read (not
 * normalized entries, which default a missing flag to true). Never throws.
 */
export function isSkillHooksEnabled(
  documents: readonly (SkillRegistryDocument | null | undefined)[],
  filePath: string,
): boolean {
  try {
    if (!Array.isArray(documents) || !isNonEmptyString(filePath)) return true;
    const key = path.resolve(filePath);
    let enabled = true;
    for (const doc of documents) {
      if (!isPlainObject(doc) || !Object.hasOwn(doc, key)) continue;
      const entry = doc[key];
      if (
        isPlainObject(entry) &&
        isPlainObject(entry.hooks) &&
        typeof entry.hooks.enabled === "boolean"
      )
        enabled = entry.hooks.enabled;
    }
    return enabled;
  } catch {
    return true;
  }
}

/**
 * Trigger manifests keyed by entry `name`, for entries with effectively `enabled === true`,
 * `available === true`, and effectively `hooks.enabled === true` only. `prompt` feeds the manifest
 * prompt, `pretool` → `before` rules, `posttool` → `after` rules; malformed lists are skipped
 * and unknown keys tolerated.
 */
export function manifestsOfRegistry(
  documents: readonly (SkillRegistryDocument | null | undefined)[],
): Record<string, TriggerManifest> {
  const manifests: Record<string, TriggerManifest> = {};
  try {
    if (!Array.isArray(documents)) return manifests;
    // Effective `enabled` and `hooks.enabled` per resolved path: the last boolean in document
    // order wins for both, so `[global, project]` lets a bare project override
    // enable/disable the skill and its hooks while the owning entry stays the candidate.
    // Availability and hook rules always come from a full candidate entry for that path; a
    // minimal override supplies neither, so it never hides the owning entry's rules — it only
    // gates them through the composed effective values below. The candidate itself need not
    // carry `hooks.enabled === true`: the composed value (project wins, default true) gates it.
    const effective = new Map<string, boolean>();
    const effectiveHooks = new Map<string, boolean>();
    const candidates = new Map<string, Record<string, unknown>>();
    for (const doc of documents) {
      if (!isPlainObject(doc)) continue;
      for (const [entryKey, value] of Object.entries(doc)) {
        if (!isPlainObject(value)) continue;
        const resolved = path.resolve(entryKey);
        if (typeof value.enabled === "boolean") effective.set(resolved, value.enabled);
        if (isPlainObject(value.hooks) && typeof value.hooks.enabled === "boolean")
          effectiveHooks.set(resolved, value.hooks.enabled);
        if (!isNonEmptyString(value.name) || value.available !== true) continue;
        if (!isPlainObject(value.hooks)) continue;
        candidates.set(resolved, value);
      }
    }
    for (const [resolved, value] of candidates) {
      if (effective.get(resolved) === false) continue;
      if (effectiveHooks.get(resolved) === false) continue;
      const hooks = value.hooks as Record<string, unknown>;
      const manifest = emptyManifest();
      manifest.prompt = isStringArray(hooks.prompt) ? [...hooks.prompt] : [];
      manifest.readFirst = isStringArray(hooks.readFirst) ? [...hooks.readFirst] : [];
      for (const kind of KINDS) {
        const phaseRules = (phase: unknown, when: TriggerWhen): void => {
          if (!isPlainObject(phase)) return;
          const list = phase[kind];
          if (isStringArray(list)) manifest[kind].push({ when, match: [...list] });
        };
        phaseRules(hooks.pretool, "before");
        phaseRules(hooks.posttool, "after");
      }
      setOwn(manifests, value.name as string, manifest);
    }
  } catch {
    return manifests;
  }
  return manifests;
}

// ---------------------------------------------------------------------------
// Disk discovery (mirrors Pi: a directory containing SKILL.md is one skill
// and is not recursed into; direct .md children of a root are standalone
// skills; subdirectories are recursed looking for SKILL.md).
// ---------------------------------------------------------------------------

/** Simple bounded frontmatter parse: the `name:` field of a leading `---` block, or null. */
function frontmatterName(text: string): string | null {
  try {
    if (typeof text !== "string") return null;
    const normalized = text
      .replace(/^\uFEFF/, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
    const lines = normalized.split("\n");
    if ((lines[0] ?? "").trimEnd() !== "---") return null;
    let closed = false;
    let found: string | null = null;
    let foundSet = false;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (line.trim() === "---") {
        closed = true;
        break;
      }
      const match = /^name\s*:\s*(.*?)\s*$/.exec(line);
      if (match === null) continue;
      let value = match[1] ?? "";
      if (value.startsWith('"') || value.startsWith("'")) {
        const quote = value[0] as string;
        const end = value.indexOf(quote, 1);
        value = end > 0 ? value.slice(1, end) : value.slice(1);
      } else {
        const commentAt = value.indexOf(" #");
        if (commentAt >= 0) value = value.slice(0, commentAt);
        value = value.trim();
      }
      if (!foundSet) {
        foundSet = true;
        found = value.length > 0 ? value : null;
      }
    }
    return closed ? found : null;
  } catch {
    return null;
  }
}

function skillNameForFile(filePath: string): string | null {
  const text = readBoundedTextFile(filePath, MAX_SKILL_FILE_BYTES);
  return text === null ? null : frontmatterName(text);
}

interface DirEntLike {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

function followedKind(entry: DirEntLike, fullPath: string): "dir" | "file" | null {
  try {
    if (entry.isSymbolicLink()) {
      const stat = statSync(fullPath);
      if (stat.isDirectory()) return "dir";
      if (stat.isFile()) return "file";
      return null;
    }
    if (entry.isDirectory()) return "dir";
    if (entry.isFile()) return "file";
    return null;
  } catch {
    return null;
  }
}

function pushDiscovered(
  out: { entry: SkillEntry; scope: SkillScope }[],
  seenPaths: Set<string>,
  filePath: string,
  scope: SkillScope,
): void {
  try {
    const resolved = path.resolve(filePath);
    if (seenPaths.has(resolved)) return;
    const name = skillNameForFile(resolved);
    if (name === null) return;
    seenPaths.add(resolved);
    out.push({
      entry: { name, filePath: resolved, baseDir: path.dirname(resolved) },
      scope,
    });
  } catch {
    // Unreadable skill file: skipped, discovery continues.
  }
}

function scanSkillDir(
  dir: string,
  scope: SkillScope,
  includeRootFiles: boolean,
  visitedDirs: Set<string>,
  seenPaths: Set<string>,
  out: { entry: SkillEntry; scope: SkillScope }[],
): void {
  try {
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return; // Symlink loop (or alias): do not descend twice.
    visitedDirs.add(realDir);

    let entries: DirEntLike[];
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as unknown as DirEntLike[];
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    // A directory containing SKILL.md is one skill root: do not recurse further.
    const skillFile = entries.find((entry) => entry.name === "SKILL.md");
    if (skillFile !== undefined && followedKind(skillFile, path.join(dir, "SKILL.md")) === "file") {
      pushDiscovered(out, seenPaths, path.join(dir, "SKILL.md"), scope);
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.name === "node_modules") continue;
      const fullPath = path.join(dir, entry.name);
      const kind = followedKind(entry, fullPath);
      if (kind === "dir") {
        scanSkillDir(fullPath, scope, false, visitedDirs, seenPaths, out);
      } else if (kind === "file" && includeRootFiles && entry.name.endsWith(".md")) {
        pushDiscovered(out, seenPaths, fullPath, scope);
      }
    }
  } catch {
    // Discovery of this directory failed; siblings and other roots still stand.
  }
}

function resolveRoots(
  cwdResolved: string,
  home: string,
  roots: { project?: readonly string[]; global?: readonly string[] } | undefined,
): { project: string[]; global: string[] } {
  const resolveList = (list: readonly string[] | undefined, defaults: string[]): string[] => {
    if (list === undefined) return defaults;
    if (!Array.isArray(list)) return [];
    const out: string[] = [];
    for (const root of list) {
      if (isNonEmptyString(root)) out.push(path.resolve(cwdResolved, root));
    }
    return out;
  };
  return {
    project: resolveList(roots?.project, [
      path.join(cwdResolved, ".pi", "skills"),
      path.join(cwdResolved, ".agents", "skills"),
    ]),
    global: resolveList(roots?.global, [
      path.join(home, ".pi", "skills"),
      path.join(home, ".agents", "skills"),
    ]),
  };
}

/**
 * Scan the project and global skill roots on disk, mirroring Pi's discovery: a directory
 * containing `SKILL.md` is one skill and is not recursed into; direct `.md` children of a root
 * are standalone skills; subdirectories are recursed looking for `SKILL.md` (`node_modules` and
 * dot-directories such as `.git` are skipped, symlink loops are not followed, order is
 * deterministic). The name comes from the frontmatter `name:` field (bounded parse, ≤64 KiB);
 * files without a valid non-empty name are skipped. `baseDir` is the skill directory
 * (`dirname(filePath)` for standalone `.md` files). Each entry carries the scope of its root.
 */
export function discoverSkillEntries(
  input: DiscoverSkillEntriesInput,
): { entry: SkillEntry; scope: SkillScope }[] {
  const out: { entry: SkillEntry; scope: SkillScope }[] = [];
  try {
    const cwdResolved = path.resolve(isNonEmptyString(input?.cwd) ? input.cwd : process.cwd());
    const home = isNonEmptyString(input?.home) ? path.resolve(cwdResolved, input.home) : homedir();
    const roots = resolveRoots(cwdResolved, home, input?.roots);
    const seenPaths = new Set<string>();
    for (const root of roots.project) {
      scanSkillDir(root, "project", true, new Set<string>(), seenPaths, out);
    }
    for (const root of roots.global) {
      scanSkillDir(root, "global", true, new Set<string>(), seenPaths, out);
    }
  } catch {
    return out;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Registry update: disk skills + host-loaded skills, additive hooks merge,
// legacy migration, append-only availability (S1-S3, S5, S7, S8, S11).
// ---------------------------------------------------------------------------

function phaseFromManifest(
  manifest: TriggerManifest | null,
  when: TriggerWhen,
): Partial<Record<ToolKind, string[]>> {
  const phase: Partial<Record<ToolKind, string[]>> = {};
  if (!manifest) return phase;
  const rawManifest = manifest as unknown as Record<string, unknown>;
  for (const kind of KINDS) {
    const rules = rawManifest[kind];
    if (!Array.isArray(rules)) continue;
    const collected: string[] = [];
    for (const rule of rules) {
      if (!isPlainObject(rule) || rule.when !== when || !Array.isArray(rule.match)) continue;
      for (const item of rule.match) {
        if (typeof item === "string") collected.push(item);
      }
    }
    const deduped = uniqueStrings(collected);
    if (deduped.length > 0) phase[kind] = deduped;
  }
  return phase;
}

function hooksFromManifest(manifest: TriggerManifest | null): SkillHooksEntry {
  const rawPrompt = manifest ? (manifest as unknown as Record<string, unknown>).prompt : undefined;
  const prompt = Array.isArray(rawPrompt)
    ? uniqueStrings(rawPrompt.filter((item): item is string => typeof item === "string"))
    : [];
  const rawReadFirst = manifest
    ? (manifest as unknown as Record<string, unknown>).readFirst
    : undefined;
  const readFirst = Array.isArray(rawReadFirst)
    ? uniqueStrings(rawReadFirst.filter((item): item is string => typeof item === "string"))
    : [];
  return {
    enabled: manifest?.enabled !== false,
    prompt,
    pretool: phaseFromManifest(manifest, "before"),
    posttool: phaseFromManifest(manifest, "after"),
    readFirst,
  };
}

function manifestForSkill(
  skill: SkillEntry,
  options: {
    manifests?: UpdateSkillRegistriesInput["manifests"] | undefined;
    readManifest?: ((file: string) => string | null) | undefined;
  },
): TriggerManifest {
  try {
    if (options.manifests !== undefined) {
      // A name present in the map (even null) wins; an absent name falls back to the folder.
      if (options.manifests instanceof Map && options.manifests.has(skill.name)) {
        return options.manifests.get(skill.name) ?? emptyManifest();
      }
      if (isPlainObject(options.manifests) && Object.hasOwn(options.manifests, skill.name)) {
        return (
          (options.manifests as Record<string, TriggerManifest | null | undefined>)[skill.name] ??
          emptyManifest()
        );
      }
    }
    const read = options.readManifest ?? readManifestDefault;
    return parseTriggersManifest(read(manifestFileIn(skill.baseDir))) ?? emptyManifest();
  } catch {
    return emptyManifest();
  }
}

function unionStrings(existing: unknown[], additions: readonly string[]): unknown[] {
  const out = [...existing];
  const present = new Set<unknown>(out);
  for (const value of additions) {
    if (!present.has(value)) {
      present.add(value);
      out.push(value);
    }
  }
  return out;
}

function mergePhaseIntoHooks(
  hooks: Record<string, unknown>,
  key: "pretool" | "posttool",
  freshPhase: Partial<Record<ToolKind, string[]>>,
): void {
  const existingPhase = hooks[key];
  if (existingPhase === undefined) {
    const copy: Record<string, unknown> = {};
    for (const kind of KINDS) {
      const additions = freshPhase[kind];
      if (additions && additions.length > 0) copy[kind] = [...additions];
    }
    hooks[key] = copy;
    return;
  }
  if (!isPlainObject(existingPhase)) return; // Malformed user value: preserve untouched.
  const mergedPhase: Record<string, unknown> = { ...existingPhase };
  for (const kind of KINDS) {
    const additions = freshPhase[kind];
    if (!additions || additions.length === 0) continue;
    const current = mergedPhase[kind];
    if (current === undefined) {
      mergedPhase[kind] = [...additions];
    } else if (Array.isArray(current)) {
      mergedPhase[kind] = unionStrings(current, additions);
    }
    // Non-array user value for this tool: preserved untouched.
  }
  hooks[key] = mergedPhase;
}

function mergeIntoExistingRegistryEntry(
  existingEntry: Record<string, unknown>,
  name: string,
  resolvedPath: string,
  available: boolean,
  freshHooks: SkillHooksEntry,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existingEntry };
  merged.name = name;
  merged.enabled = typeof existingEntry.enabled === "boolean" ? existingEntry.enabled : true;
  merged.available = available;
  merged.path = resolvedPath;
  const existingHooks = existingEntry.hooks;
  if (isPlainObject(existingHooks)) {
    const hooks: Record<string, unknown> = { ...existingHooks };
    hooks.enabled = typeof existingHooks.enabled === "boolean" ? existingHooks.enabled : true;
    if (existingHooks.prompt === undefined) {
      hooks.prompt = [...freshHooks.prompt];
    } else if (Array.isArray(existingHooks.prompt)) {
      hooks.prompt = unionStrings(existingHooks.prompt, freshHooks.prompt);
    }
    // Non-array prompt: preserve the user value untouched.
    if (existingHooks.readFirst === undefined) {
      hooks.readFirst = [...freshHooks.readFirst];
    } else if (Array.isArray(existingHooks.readFirst)) {
      hooks.readFirst = unionStrings(existingHooks.readFirst, freshHooks.readFirst);
    }
    // Non-array readFirst: preserve the user value untouched.
    mergePhaseIntoHooks(hooks, "pretool", freshHooks.pretool);
    mergePhaseIntoHooks(hooks, "posttool", freshHooks.posttool);
    merged.hooks = hooks;
  } else {
    merged.hooks = {
      enabled: freshHooks.enabled,
      prompt: [...freshHooks.prompt],
      pretool: { ...freshHooks.pretool },
      posttool: { ...freshHooks.posttool },
      readFirst: [...freshHooks.readFirst],
    };
  }
  return merged;
}

function sanitizeLegacyPhase(value: unknown): Record<string, string[]> {
  const phase: Record<string, string[]> = {};
  if (!isPlainObject(value)) return phase;
  for (const key of Object.keys(value)) {
    const list = value[key];
    if (isStringArray(list)) setOwn(phase, key, [...list]);
  }
  return phase;
}

/** Seed a fresh global document from the legacy catalog object (read-only migration, S1). */
function seedFromLegacy(doc: SkillRegistryDocument, legacy: Record<string, unknown>): void {
  for (const [name, old] of Object.entries(legacy)) {
    if (!isNonEmptyString(name)) continue;
    if (!isPlainObject(old) || !isNonEmptyString(old.path)) continue;
    const resolved = path.resolve(old.path);
    const entry: SkillRegistryEntry = {
      name,
      enabled: true,
      available: false,
      path: resolved,
      hooks: {
        enabled: old.enabled !== false,
        prompt: isStringArray(old.prompt) ? [...old.prompt] : [],
        pretool: sanitizeLegacyPhase(old.pretool) as SkillHooksEntry["pretool"],
        posttool: sanitizeLegacyPhase(old.posttool) as SkillHooksEntry["posttool"],
        readFirst: isStringArray(old.readFirst) ? [...old.readFirst] : [],
      },
    };
    setOwn(doc, resolved, entry);
  }
}

interface ScopeDocState {
  file: string;
  text: string | null;
  doc: SkillRegistryDocument | null;
}

function readScopeDoc(file: string, read: (file: string) => string | null): ScopeDocState {
  let text: string | null = null;
  try {
    text = read(file);
  } catch {
    text = null;
  }
  if (text === null) return { file, text: null, doc: {} };
  const parsed = parseRegistry(text);
  if (parsed === null) return { file, text, doc: null };
  const doc: SkillRegistryDocument = {};
  for (const [key, value] of Object.entries(parsed)) setOwn(doc, key, value);
  return { file, text, doc };
}

interface NormalizedSkill {
  entry: SkillEntry;
  resolvedPath: string;
  scope: SkillScope;
  loaded: boolean;
}

function normalizeLoadedSkills(cwd: string, loadedSkills: unknown): NormalizedSkill[] {
  const out: NormalizedSkill[] = [];
  try {
    if (!Array.isArray(loadedSkills)) return out;
    for (const raw of loadedSkills) {
      if (!isPlainObject(raw)) continue;
      if (!isNonEmptyString(raw.name) || !isNonEmptyString(raw.filePath)) continue;
      const filePath = raw.filePath;
      const baseDir = isNonEmptyString(raw.baseDir) ? raw.baseDir : path.dirname(filePath);
      out.push({
        entry: { name: raw.name, filePath, baseDir },
        resolvedPath: path.resolve(filePath),
        scope: classifyScope(filePath, cwd),
        loaded: true,
      });
    }
  } catch {
    return out;
  }
  return out;
}

function applySkillsToDoc(
  state: ScopeDocState,
  skills: NormalizedSkill[],
  options: {
    manifests?: UpdateSkillRegistriesInput["manifests"] | undefined;
    readManifest?: ((file: string) => string | null) | undefined;
  },
  preserve: { scope: SkillScope; cwd: string; otherScopePaths: ReadonlySet<string> },
): void {
  const doc = state.doc;
  if (doc === null) return;
  const seen = new Set<string>();
  for (const skill of skills) {
    seen.add(skill.resolvedPath);
    const manifest = manifestForSkill(skill.entry, options);
    const freshHooks = hooksFromManifest(manifest);
    if (!Object.hasOwn(doc, skill.resolvedPath)) {
      setOwn(doc, skill.resolvedPath, {
        name: skill.entry.name,
        enabled: true,
        available: skill.loaded,
        path: skill.resolvedPath,
        hooks: freshHooks,
      });
      continue;
    }
    const existing = doc[skill.resolvedPath];
    if (isPlainObject(existing)) {
      setOwn(
        doc,
        skill.resolvedPath,
        mergeIntoExistingRegistryEntry(
          existing,
          skill.entry.name,
          skill.resolvedPath,
          skill.loaded,
          freshHooks,
        ),
      );
    }
    // A non-object existing value at the key: preserved untouched.
  }
  // Append-only: every other well-formed entry stays, with available forced to false.
  // Entries whose skill belongs to the other scope are project overrides: they survive
  // untouched — never flipped to unavailable, never given hooks/available, never deleted.
  for (const [key, value] of Object.entries(doc)) {
    if (seen.has(key)) continue;
    if (preserve.otherScopePaths.has(key)) continue;
    if (classifyScope(key, preserve.cwd) !== preserve.scope) continue;
    if (isWellFormedEntry(value)) {
      const copy: Record<string, unknown> = { ...value };
      copy.available = false;
      setOwn(doc, key, copy);
    }
    // Malformed existing entries are preserved untouched.
  }
}

function finalizeScopeDoc(
  state: ScopeDocState,
  write: (file: string, text: string) => boolean,
  createWhenEmpty: boolean,
): { doc: SkillRegistryDocument | null; persisted: boolean } {
  if (state.doc === null) return { doc: null, persisted: true };
  if (!createWhenEmpty && state.text === null && Object.keys(state.doc).length === 0) {
    return { doc: state.doc, persisted: true };
  }
  let formatted: string;
  try {
    formatted = formatRegistry(state.doc);
  } catch {
    return { doc: state.doc, persisted: false };
  }
  if (state.text !== formatted) {
    // Reporting the updated document still stands when writing fails, but the
    // update must not be cached as if it had persisted: the next call retries.
    try {
      if (write(state.file, formatted) !== true) return { doc: state.doc, persisted: false };
    } catch {
      return { doc: state.doc, persisted: false };
    }
  }
  return { doc: state.doc, persisted: true };
}

/** Last successful update per registry-file pair, for the unchanged-input short-circuit. */
const updateCache = new Map<
  string,
  {
    signature: string;
    globalStamp: string | null;
    projectStamp: string | null;
    result: SkillRegistryUpdate;
  }
>();

/** `<mtimeMs>:<size>` stamp of a file, or null when it cannot be stat'ed. */
function fileStamp(file: string): string | null {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

/** Deterministic JSON for plain data (Map-aware, object keys sorted); null when unserializable. */
function stableStringify(value: unknown): string | null {
  try {
    if (value === undefined) return "undefined";
    if (value instanceof Map) {
      const entries = [...value.entries()].sort(([a], [b]) =>
        String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
      );
      return `[${entries.map(([k, v]) => `${stableStringify(k)}:${stableStringify(v)}`).join(",")}]`;
    }
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableStringify(item)).join(",")}]`;
    }
    if (isPlainObject(value)) {
      const parts = Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
      return `{${parts.join(",")}}`;
    }
    const json = JSON.stringify(value) as string | undefined;
    return json ?? "undefined";
  } catch {
    return null;
  }
}

function cloneUpdate(result: SkillRegistryUpdate): SkillRegistryUpdate {
  return JSON.parse(JSON.stringify(result)) as SkillRegistryUpdate;
}

/**
 * Update both registries from the host-loaded skills plus a disk scan: new skills are recorded
 * keyed by resolved path, existing entries keep their key order, unknown keys, user hook values,
 * and disabled flags while fresh manifest rules merge additively; entries not seen in this
 * update stay append-only with `available: false`. A missing global file is seeded once
 * from the legacy catalog (read-only, S1). Each document is written back formatted only when its
 * text changed; the project file is never created without project entries. A scope whose
 * existing file is invalid JSON / not a plain object yields null and is left byte-untouched.
 * With the default filesystem IO, a repeat call whose host-loaded signature and both
 * registry file stamps are unchanged returns the last result without rescanning disk;
 * an update whose write failed is never cached, so the next call retries the write.
 * Never throws.
 */
export function updateSkillRegistries(input: UpdateSkillRegistriesInput): SkillRegistryUpdate {
  try {
    const cwd = isNonEmptyString(input?.cwd) ? input.cwd : process.cwd();
    const home = isNonEmptyString(input?.home) ? path.resolve(cwd, input.home) : homedir();
    const globalFile = isNonEmptyString(input?.globalFile)
      ? input.globalFile
      : isNonEmptyString(input?.home)
        ? path.join(home, ".pi", "skills", "skills.json")
        : globalRegistryFile();
    const projectFile = isNonEmptyString(input?.projectFile)
      ? input.projectFile
      : projectRegistryFile(cwd);
    const read = input?.read ?? readRegistryText;
    const write = input?.write ?? writeRegistryFile;

    // Short-circuit: with the default filesystem IO, an unchanged host-loaded signature
    // (skill identities + supplied manifests) and unchanged registry files make the full
    // disk scan and merge a no-op repeat of the last update.
    const loadedForSignature = normalizeLoadedSkills(cwd, input?.loadedSkills);
    const manifestsStamp = input?.manifests === undefined ? "" : stableStringify(input.manifests);
    const cacheEligible =
      input?.read === undefined &&
      input?.write === undefined &&
      input?.readManifest === undefined &&
      manifestsStamp !== null;
    const cacheKey = cacheEligible
      ? stableStringify({
          cwd,
          home,
          globalFile,
          projectFile,
          roots: input?.roots ?? null,
          legacyFile: input?.legacyFile ?? null,
        })
      : null;
    const signature = cacheEligible
      ? stableStringify({
          loaded: loadedForSignature.map((skill) => [
            skill.entry.name,
            skill.resolvedPath,
            skill.entry.baseDir,
          ]),
          manifests: manifestsStamp,
        })
      : null;
    if (cacheKey !== null && signature !== null) {
      const cached = updateCache.get(cacheKey);
      if (
        cached !== undefined &&
        cached.signature === signature &&
        cached.globalStamp === fileStamp(globalFile) &&
        cached.projectStamp === fileStamp(projectFile)
      ) {
        return cloneUpdate(cached.result);
      }
    }

    const globalState = readScopeDoc(globalFile, read);
    const projectState = readScopeDoc(projectFile, read);

    // One-time legacy migration into a missing global registry (never writes/deletes legacy).
    if (globalState.text === null && globalState.doc !== null && input?.legacyFile !== null) {
      const legacyPath =
        typeof input?.legacyFile === "string" && input.legacyFile.length > 0
          ? input.legacyFile
          : isNonEmptyString(input?.home)
            ? path.join(home, ".agents", "hooks.json")
            : legacyCatalogFile();
      try {
        const legacyText = read(legacyPath);
        const legacy = parseRegistry(legacyText);
        if (legacy !== null) seedFromLegacy(globalState.doc, legacy);
      } catch {
        // Unreadable/invalid legacy catalog: continue the normal update from an empty seed.
      }
    }

    const loaded = loadedForSignature;
    const hostLoadedPaths = new Set(loaded.map((skill) => skill.resolvedPath));

    let disk: NormalizedSkill[] = [];
    try {
      disk = discoverSkillEntries({
        cwd,
        ...(input?.roots !== undefined ? { roots: input.roots } : {}),
        home,
      }).map((found) => ({
        entry: found.entry,
        resolvedPath: path.resolve(found.entry.filePath),
        scope: found.scope,
        loaded: hostLoadedPaths.has(path.resolve(found.entry.filePath)),
      }));
    } catch {
      disk = [];
    }

    const manifestOptions = { manifests: input?.manifests, readManifest: input?.readManifest };

    const allSkills = [...loaded, ...disk];
    for (const scope of ["global", "project"] as const) {
      const state = scope === "global" ? globalState : projectState;
      if (state.doc === null) continue;
      const loadedForScope = loaded.filter((skill) => skill.scope === scope);
      const loadedPaths = new Set(loadedForScope.map((skill) => skill.resolvedPath));
      const diskForScope = disk.filter(
        (skill) => skill.scope === scope && !loadedPaths.has(skill.resolvedPath),
      );
      const otherScopePaths = new Set(
        allSkills.filter((skill) => skill.scope !== scope).map((skill) => skill.resolvedPath),
      );
      applySkillsToDoc(state, [...loadedForScope, ...diskForScope], manifestOptions, {
        scope,
        cwd,
        otherScopePaths,
      });
    }

    const globalFinal = finalizeScopeDoc(globalState, write, true);
    const projectFinal = finalizeScopeDoc(projectState, write, false);
    const result: SkillRegistryUpdate = { global: globalFinal.doc, project: projectFinal.doc };
    if (
      cacheKey !== null &&
      signature !== null &&
      globalFinal.persisted &&
      projectFinal.persisted
    ) {
      if (updateCache.size >= 32) updateCache.clear();
      updateCache.set(cacheKey, {
        signature,
        globalStamp: fileStamp(globalFile),
        projectStamp: fileStamp(projectFile),
        result: cloneUpdate(result),
      });
    }
    return result;
  } catch {
    return { global: null, project: null };
  }
}

/**
 * Set one flag on the entry at `path.resolve(skillPath)` in a registry file, for the `/skills`
 * panel: `enabled` toggles the whole skill, `hooksEnabled` toggles only its hooks. Writes
 * the document formatted via atomic write, preserving unknown keys, and never touches
 * `available` or hook rules. Returns false (no write) when the file is missing/invalid or the
 * entry is absent/malformed. Never throws.
 */
export function setSkillFlag(
  file: string,
  skillPath: string,
  flag: "enabled" | "hooksEnabled",
  value: boolean,
): boolean {
  try {
    if (!isNonEmptyString(file) || !isNonEmptyString(skillPath)) return false;
    if (flag !== "enabled" && flag !== "hooksEnabled") return false;
    if (typeof value !== "boolean") return false;
    const text = readRegistryText(file);
    if (text === null) return false;
    const parsed = parseRegistry(text);
    if (parsed === null) return false;
    const key = path.resolve(skillPath);
    if (!Object.hasOwn(parsed, key)) return false;
    const existing = parsed[key];
    if (!isWellFormedEntry(existing)) return false;

    const doc: SkillRegistryDocument = {};
    for (const [entryKey, entryValue] of Object.entries(parsed)) setOwn(doc, entryKey, entryValue);
    const entry: Record<string, unknown> = { ...existing };
    if (flag === "enabled") {
      entry.enabled = value;
    } else {
      const hooks: Record<string, unknown> = isPlainObject(existing.hooks)
        ? { ...existing.hooks }
        : {};
      hooks.enabled = value;
      entry.hooks = hooks;
    }
    setOwn(doc, key, entry);
    return writeRegistryFile(file, formatRegistry(doc));
  } catch {
    return false;
  }
}

/**
 * Set (or, with `null`, remove) the project-level `enabled` override at `path.resolve(skillPath)`
 * in the project registry file: a boolean creates a minimal `{ name, path, enabled }` entry
 * when absent — the same skill the global registry owns, disabled/enabled only for this project —
 * or updates the existing entry preserving every key, never adding `available`/`hooks` and never
 * touching hook rules. `null` deletes a minimal override entry outright, and resets a full
 * (project-scope) entry to `enabled: true` instead of deleting it. A missing file may be created
 * for a boolean (with a non-empty name); an invalid JSON file is left byte-untouched and returns
 * false, as do an absent entry for `null` and a nameless creation. Never touches any global file.
 * Never throws.
 */
export function setProjectEnabledOverride(
  projectFile: string,
  skillPath: string,
  name: string,
  value: boolean | null,
): boolean {
  try {
    if (!isNonEmptyString(projectFile) || !isNonEmptyString(skillPath)) return false;
    if (value !== null && typeof value !== "boolean") return false;
    const key = path.resolve(skillPath);
    const text = readRegistryText(projectFile);
    const doc: SkillRegistryDocument = {};
    if (text !== null) {
      const parsed = parseRegistry(text);
      if (parsed === null) return false; // Invalid JSON: byte-untouched.
      for (const [entryKey, entryValue] of Object.entries(parsed))
        setOwn(doc, entryKey, entryValue);
    }
    const hasEntry = Object.hasOwn(doc, key);
    if (value === null) {
      if (!hasEntry) return false;
      const existing = doc[key];
      if (!isPlainObject(existing)) return false;
      // A full (project-scope) entry is reset to `enabled: true`; a bare override loses just its
      // `enabled` key and is deleted only when nothing but `name`/`path` remains — so an entry
      // also carrying a hooks override survives as a hooks-only override.
      const isFullEntry = Object.hasOwn(existing, "available");
      const override: Record<string, unknown> = { ...existing };
      if (!isFullEntry) delete override.enabled;
      const onlyNamePath =
        !isFullEntry &&
        Object.keys(override).every((field) => field === "name" || field === "path");
      const next: SkillRegistryDocument = {};
      for (const [entryKey, entryValue] of Object.entries(doc)) {
        if (entryKey === key && onlyNamePath) continue;
        if (entryKey === key) {
          const entry: Record<string, unknown> = isFullEntry
            ? { ...(entryValue as Record<string, unknown>), enabled: true }
            : override;
          setOwn(next, entryKey, entry);
        } else {
          setOwn(next, entryKey, entryValue);
        }
      }
      return writeRegistryFile(projectFile, formatRegistry(next));
    }
    if (!hasEntry) {
      if (!isNonEmptyString(name)) return false;
      setOwn(doc, key, { name, path: key, enabled: value });
      return writeRegistryFile(projectFile, formatRegistry(doc));
    }
    const existing = doc[key];
    if (!isPlainObject(existing)) return false;
    const entry: Record<string, unknown> = { ...existing };
    entry.enabled = value;
    if (!isNonEmptyString(entry.name) && isNonEmptyString(name)) entry.name = name;
    if (!isNonEmptyString(entry.path)) entry.path = key;
    setOwn(doc, key, entry);
    return writeRegistryFile(projectFile, formatRegistry(doc));
  } catch {
    return false;
  }
}

/**
 * Set (or, with `null`, remove) the project-level `hooks.enabled` override at
 * `path.resolve(skillPath)` in the project registry file: a boolean creates a minimal
 * `{ name, path, hooks: { enabled } }` entry when absent — the same skill the global registry
 * owns, with only its hooks disabled/enabled for this project — or updates the existing entry
 * preserving every key (including an `enabled` override and, on a full entry, its hook rules),
 * never adding `available`. `null` removes just the hooks flag and deletes the entry only when
 * nothing but `name`/`path` remains (so an entry carrying only an `enabled` override survives);
 * a full (project-scope) entry instead has its `hooks.enabled` reset to true. A missing file may
 * be created for a boolean (with a non-empty name); an invalid JSON file is left byte-untouched
 * and returns false, as do an absent entry for `null` and a nameless creation. Never touches any
 * global file. Never throws.
 */
export function setProjectHooksOverride(
  projectFile: string,
  skillPath: string,
  name: string,
  value: boolean | null,
): boolean {
  try {
    if (!isNonEmptyString(projectFile) || !isNonEmptyString(skillPath)) return false;
    if (value !== null && typeof value !== "boolean") return false;
    const key = path.resolve(skillPath);
    const text = readRegistryText(projectFile);
    const doc: SkillRegistryDocument = {};
    if (text !== null) {
      const parsed = parseRegistry(text);
      if (parsed === null) return false; // Invalid JSON: byte-untouched.
      for (const [entryKey, entryValue] of Object.entries(parsed))
        setOwn(doc, entryKey, entryValue);
    }
    const hasEntry = Object.hasOwn(doc, key);
    if (value === null) {
      if (!hasEntry) return false;
      const existing = doc[key];
      if (!isPlainObject(existing)) return false;
      const isFullEntry = Object.hasOwn(existing, "available");
      const override: Record<string, unknown> = { ...existing };
      if (isFullEntry) {
        const hooks: Record<string, unknown> = isPlainObject(existing.hooks)
          ? { ...existing.hooks }
          : {};
        hooks.enabled = true;
        override.hooks = hooks;
      } else {
        const hooks: Record<string, unknown> = isPlainObject(existing.hooks)
          ? { ...existing.hooks }
          : {};
        delete hooks.enabled;
        if (Object.keys(hooks).length === 0) delete override.hooks;
        else override.hooks = hooks;
      }
      const onlyNamePath =
        !isFullEntry &&
        Object.keys(override).every((field) => field === "name" || field === "path");
      const next: SkillRegistryDocument = {};
      for (const [entryKey, entryValue] of Object.entries(doc)) {
        if (entryKey === key && onlyNamePath) continue;
        setOwn(next, entryKey, entryKey === key ? override : entryValue);
      }
      return writeRegistryFile(projectFile, formatRegistry(next));
    }
    if (!hasEntry) {
      if (!isNonEmptyString(name)) return false;
      setOwn(doc, key, { name, path: key, hooks: { enabled: value } });
      return writeRegistryFile(projectFile, formatRegistry(doc));
    }
    const existing = doc[key];
    if (!isPlainObject(existing)) return false;
    const entry: Record<string, unknown> = { ...existing };
    const hooks: Record<string, unknown> = isPlainObject(existing.hooks)
      ? { ...existing.hooks }
      : {};
    hooks.enabled = value;
    entry.hooks = hooks;
    if (!isNonEmptyString(entry.name) && isNonEmptyString(name)) entry.name = name;
    if (!isNonEmptyString(entry.path)) entry.path = key;
    setOwn(doc, key, entry);
    return writeRegistryFile(projectFile, formatRegistry(doc));
  } catch {
    return false;
  }
}
