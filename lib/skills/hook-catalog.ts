/**
 * The global skill hook catalog at `~/.agents/hooks.json` (S1, S2, S5, S6, S7).
 *
 * Flat document keyed by skill name. Session start consumes this catalog (never the per-skill
 * folders); updates are additive unions that never delete or overwrite user-added values. An
 * existing file that is not a valid JSON object is left byte-untouched. Pure and Pi-independent.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { SkillEntry, TriggerManifest, TriggerWhen } from "./skill-triggers.ts";
import {
  emptyManifest,
  KINDS,
  manifestFileIn,
  parseTriggersManifest,
  readBoundedTextFile,
  readManifestDefault,
} from "./skill-triggers.ts";

/** Environment variable overriding the catalog file location. */
export const CATALOG_FILE_ENV = "PI_WORKSPACES_HOOKS_FILE";

const MAX_CATALOG_BYTES = 256 * 1024;
const ENTRY_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "path",
  "prompt",
  "pretool",
  "posttool",
]);
const TOOL_KEYS: ReadonlySet<string> = new Set([...KINDS]);
type ToolKind = (typeof KINDS)[number];

/** A parsed catalog document: hook name → unknown entry value. */
export type CatalogDocument = Record<string, unknown>;

/** A well-formed catalog entry written by this module. */
export interface CatalogEntry {
  enabled: boolean;
  path: string;
  prompt: string[];
  pretool: Partial<Record<ToolKind, string[]>>;
  posttool: Partial<Record<ToolKind, string[]>>;
}

export interface CatalogFileOptions {
  /** Explicit catalog file; wins over the environment override. */
  file?: string;
}

export interface MergeCatalogOptions {
  /** Name → manifest map; when supplied, no skill folder is read (catalog mode). */
  manifests?:
    | Record<string, TriggerManifest | null | undefined>
    | Map<string, TriggerManifest | null | undefined>;
  /** Reads a manifest file by path; defaults to the trigger manifest reader. */
  readManifest?: (file: string) => string | null;
}

export interface PrepareCatalogOptions extends MergeCatalogOptions, CatalogFileOptions {
  /** Reads the existing catalog text; defaults to {@link readCatalogText}. */
  readCatalog?: (file: string) => string | null;
  /** Writes the catalog text; defaults to {@link writeCatalogFile}. */
  writeCatalog?: (file: string, text: string) => boolean;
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

/** Resolve the catalog file: explicit option → `PI_WORKSPACES_HOOKS_FILE` → `~/.agents/hooks.json`. */
export function catalogFile(options: CatalogFileOptions = {}): string {
  try {
    if (isNonEmptyString(options?.file)) return options.file;
  } catch {
    // Fall through to the environment/default resolution.
  }
  const fromEnv = process.env[CATALOG_FILE_ENV];
  if (isNonEmptyString(fromEnv)) return fromEnv;
  return path.join(homedir(), ".agents", "hooks.json");
}

/** Read the catalog text: regular file only, non-blocking, at most 256 KiB. Never throws. */
export function readCatalogText(file: string): string | null {
  return readBoundedTextFile(file, MAX_CATALOG_BYTES);
}

/** Parse catalog text; only a valid JSON plain object is a document, everything else is null. */
export function parseCatalog(text: string | null | undefined): CatalogDocument | null {
  try {
    if (typeof text !== "string") return null;
    const parsed = JSON.parse(text) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Format a catalog document as 2-space JSON with a trailing newline. */
export function formatCatalog(document: CatalogDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Write catalog text atomically: create the parent directory, write a temp file in it, then
 * rename over the target. The temp file is cleaned up on failure. Returns success; never throws.
 */
export function writeCatalogFile(file: string, text: string): boolean {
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

function phaseLists(
  entry: Record<string, unknown>,
  key: "pretool" | "posttool",
  when: TriggerWhen,
): Partial<Record<ToolKind, { when: TriggerWhen; match: string[] }[]>> | null {
  const value = entry[key];
  const lists: Partial<Record<ToolKind, { when: TriggerWhen; match: string[] }[]>> = {};
  if (value === undefined) return lists;
  if (!isPlainObject(value)) return null;
  for (const tool of Object.keys(value)) {
    if (!TOOL_KEYS.has(tool)) return null;
    const list = value[tool];
    if (!isStringArray(list)) return null;
    lists[tool as ToolKind] = [{ when, match: [...list] }];
  }
  return lists;
}

/**
 * Convert one catalog entry to a trigger manifest, or null when the entry is disabled
 * (`enabled: false`), has a non-boolean `enabled`, a missing/non-string `path`, an unknown key,
 * or malformed `prompt`/`pretool`/`posttool`. `pretool` maps to `before`, `posttool` to `after`.
 */
export function manifestOfEntry(entry: unknown): TriggerManifest | null {
  try {
    if (!isPlainObject(entry)) return null;
    for (const key of Object.keys(entry)) {
      if (!ENTRY_KEYS.has(key)) return null;
    }
    if (Object.hasOwn(entry, "enabled")) {
      if (typeof entry.enabled !== "boolean") return null;
      if (entry.enabled === false) return null;
    }
    if (!isNonEmptyString(entry.path)) return null;
    let prompt: string[] = [];
    if (entry.prompt !== undefined) {
      if (!isStringArray(entry.prompt)) return null;
      prompt = [...entry.prompt];
    }
    const pre = phaseLists(entry, "pretool", "before");
    if (pre === null) return null;
    const post = phaseLists(entry, "posttool", "after");
    if (post === null) return null;
    const manifest: TriggerManifest = { bash: [], read: [], write: [], edit: [], prompt };
    for (const kind of KINDS) {
      const preRules = pre[kind];
      if (preRules) manifest[kind].push(...preRules);
      const postRules = post[kind];
      if (postRules) manifest[kind].push(...postRules);
    }
    return manifest;
  } catch {
    return null;
  }
}

/** Map every catalog entry that produces a manifest, by hook name. Invalid documents yield {}. */
export function manifestsOf(
  document: CatalogDocument | null | undefined,
): Record<string, TriggerManifest> {
  const manifests: Record<string, TriggerManifest> = {};
  try {
    if (!isPlainObject(document)) return manifests;
    for (const [name, entry] of Object.entries(document)) {
      const manifest = manifestOfEntry(entry);
      if (manifest !== null) setOwn(manifests, name, manifest);
    }
  } catch {
    return manifests;
  }
  return manifests;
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

function phaseFromManifest(
  manifest: TriggerManifest | null,
  when: TriggerWhen,
): Partial<Record<ToolKind, string[]>> {
  const phase: Partial<Record<ToolKind, string[]>> = {};
  if (!manifest) return phase;
  for (const kind of KINDS) {
    const collected: string[] = [];
    for (const rule of manifest[kind]) {
      if (rule.when === when) collected.push(...rule.match);
    }
    const deduped = uniqueStrings(collected);
    if (deduped.length > 0) phase[kind] = deduped;
  }
  return phase;
}

/**
 * Build a fresh catalog entry for a skill file and its manifest (or null). Always carries
 * `enabled: true`, `path`, `prompt`, `pretool`, and `posttool`, with only non-empty tool keys.
 */
export function entryFromManifest(
  filePath: string,
  manifest: TriggerManifest | null,
): CatalogEntry {
  return {
    enabled: true,
    path: filePath,
    prompt: manifest ? [...manifest.prompt] : [],
    pretool: phaseFromManifest(manifest, "before"),
    posttool: phaseFromManifest(manifest, "after"),
  };
}

function manifestForSkill(skill: SkillEntry, options: MergeCatalogOptions): TriggerManifest {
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

function mergePhase(
  existingEntry: Record<string, unknown>,
  key: "pretool" | "posttool",
  freshPhase: Partial<Record<ToolKind, string[]>>,
): void {
  const existingPhase = existingEntry[key];
  if (existingPhase === undefined) {
    existingEntry[key] = { ...freshPhase };
    return;
  }
  if (!isPlainObject(existingPhase)) return; // Malformed user value: preserve untouched.
  const mergedPhase: Record<string, unknown> = { ...(existingPhase as Record<string, unknown>) };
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
  existingEntry[key] = mergedPhase;
}

function mergeIntoExisting(
  existingEntry: Record<string, unknown>,
  skill: SkillEntry,
  fresh: CatalogEntry,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existingEntry };
  merged.enabled = typeof existingEntry.enabled === "boolean" ? existingEntry.enabled : true;
  merged.path = skill.filePath;
  if (existingEntry.prompt === undefined) {
    merged.prompt = [...fresh.prompt];
  } else if (Array.isArray(existingEntry.prompt)) {
    merged.prompt = unionStrings(existingEntry.prompt, fresh.prompt);
  }
  // Non-array prompt: preserve the user value untouched.
  mergePhase(merged, "pretool", fresh.pretool);
  mergePhase(merged, "posttool", fresh.posttool);
  return merged;
}

/**
 * Additive union of discovered skills into a catalog document. Existing entries keep their key
 * order and all unknown keys; user values are never deleted; `enabled` is preserved when boolean
 * (else true); `path` is refreshed to the skill's filePath; prompt and each phase tool list gain
 * missing strings without duplicates. Skills with `disableModelInvocation` or missing
 * name/filePath/baseDir are skipped. The input document is not mutated.
 */
export function mergeCatalog(
  document: CatalogDocument | null | undefined,
  skills: readonly SkillEntry[],
  options: MergeCatalogOptions = {},
): CatalogDocument {
  const merged: CatalogDocument = {};
  try {
    if (isPlainObject(document)) {
      for (const [name, entry] of Object.entries(document)) setOwn(merged, name, entry);
    }
    if (!Array.isArray(skills)) return merged;
    for (const raw of skills) {
      if (!isPlainObject(raw)) continue;
      if (!isNonEmptyString(raw.name)) continue;
      if (!isNonEmptyString(raw.filePath)) continue;
      if (!isNonEmptyString(raw.baseDir)) continue;
      if (raw.disableModelInvocation === true) continue;
      const skill: SkillEntry = {
        name: raw.name,
        filePath: raw.filePath,
        baseDir: raw.baseDir,
      };
      const manifest = manifestForSkill(skill, options);
      const fresh = entryFromManifest(skill.filePath, manifest);
      const name = skill.name;
      if (!Object.hasOwn(merged, name)) {
        setOwn(merged, name, fresh);
        continue;
      }
      const existing = merged[name];
      if (isPlainObject(existing)) {
        setOwn(merged, name, mergeIntoExisting(existing, skill, fresh));
      }
      // A non-object existing entry is a user value: preserved untouched.
    }
  } catch {
    return merged;
  }
  return merged;
}

/**
 * Load the catalog file (if any), merge the discovered skills into it, and write it back —
 * formatted, and only when the text changed. When the existing file is not a valid JSON object
 * document, returns null WITHOUT writing (the file stays byte-untouched). Never throws.
 */
export function prepareCatalog(
  skills: readonly SkillEntry[],
  options: PrepareCatalogOptions = {},
): CatalogDocument | null {
  try {
    const file = catalogFile(options);
    const readCatalog = options.readCatalog ?? readCatalogText;
    let existingText: string | null;
    try {
      existingText = readCatalog(file);
    } catch {
      existingText = null;
    }
    let document: CatalogDocument;
    if (existingText === null) {
      document = {};
    } else {
      const parsed = parseCatalog(existingText);
      if (parsed === null) return null;
      document = parsed;
    }
    const merged = mergeCatalog(document, skills, options);
    const formatted = formatCatalog(merged);
    if (existingText !== formatted) {
      const writeCatalog = options.writeCatalog ?? writeCatalogFile;
      try {
        writeCatalog(file, formatted);
      } catch {
        // Reporting the merged document still stands; writing is best-effort here.
      }
    }
    return merged;
  } catch {
    return null;
  }
}
