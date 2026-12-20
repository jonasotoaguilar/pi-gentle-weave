/**
 * Which files belong to a skill.
 *
 * A folder skill owns its `SKILL.md` and the markdown documents under that folder (references,
 * other docs); scripts and other assets in the folder are not skill-read files, so running them
 * through bash stays allowed. A standalone `.md` skill owns only its own file, because its folder
 * also hosts sibling skills. Paths are canonicalized through realpath first so a symlink, `..` or
 * a prefix-similar sibling folder cannot smuggle a read in or out. The panel uses this to keep
 * every skill read whole through the `read` tool: bash reads are refused and `read` calls on
 * these paths lose their `offset`/`limit`.
 */

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface SkillFileScope {
  name: string;
  /** Canonical absolute path of the skill document (its SKILL.md, or a standalone .md skill). */
  filePath: string;
  /** Canonical skill folder for a folder skill; null for a standalone .md skill. */
  dir: string | null;
}

export interface SkillFileOwner {
  name: string;
  /** Canonical absolute path the caller pointed at. */
  path: string;
  /** Canonical document that owns the path. */
  filePath: string;
}

/** Resolve an absolute path through the realpath of its existing parent (a new file has none). */
function canonicalizeAbsolute(absolute: string): string {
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

function targetInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Scopes for the loaded/registered skills: one per readable skill document, deduplicated. */
export function skillFileScopes(
  skills: readonly { name?: unknown; filePath?: unknown; baseDir?: unknown }[],
): SkillFileScope[] {
  const scopes: SkillFileScope[] = [];
  const seen = new Set<string>();
  for (const skill of skills) {
    if (typeof skill?.filePath !== "string" || skill.filePath === "") continue;
    const filePath = canonicalizeAbsolute(resolve(skill.filePath));
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    const name =
      typeof skill.name === "string" && skill.name !== "" ? skill.name : basename(filePath);
    const folder =
      basename(filePath) === "SKILL.md" ? canonicalizeAbsolute(dirname(filePath)) : null;
    scopes.push({ name, filePath, dir: folder });
  }
  return scopes;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Resolve a read-tool path argument the way Pi's read tool does before opening it: unicode
 * spaces become plain spaces, a leading `@` is stripped, `~` expands to the home directory and a
 * `file://` URL converts to a local path; a relative path resolves against the session cwd.
 */
function resolveReadCandidate(candidate: string, cwd: string): string {
  let text = candidate.replace(UNICODE_SPACES, " ");
  if (text.startsWith("@")) text = text.slice(1);
  if (text === "~") text = homedir();
  else if (text.startsWith("~/")) text = join(homedir(), text.slice(2));
  if (/^file:\/\//.test(text)) {
    try {
      text = fileURLToPath(text);
    } catch {
      // A malformed URL stays literal: it can only match a file literally named that way.
    }
  }
  return isAbsolute(text) ? text : resolve(cwd, text);
}

/**
 * The path Pi's read tool actually opens: the literal path when it exists, otherwise the first
 * existing fallback (macOS screenshot AM/PM narrow space, NFD form, curly apostrophes, and NFD
 * with curly apostrophes). When none exists the literal path stands.
 */
function resolvedReadPath(resolved: string): string {
  if (existsSync(resolved)) return resolved;
  const nfd = resolved.normalize("NFD");
  const variants = [
    resolved.replace(/ (AM|PM)\./gi, `\u202F$1.`),
    nfd,
    resolved.replace(/'/g, "\u2019"),
    nfd.replace(/'/g, "\u2019"),
  ];
  for (const candidate of variants) {
    if (candidate !== resolved && existsSync(candidate)) return candidate;
  }
  return resolved;
}

function ownerOfCanonical(
  canonical: string,
  scopes: readonly SkillFileScope[],
): SkillFileOwner | null {
  for (const scope of scopes) {
    if (canonical === scope.filePath) {
      return { name: scope.name, path: canonical, filePath: scope.filePath };
    }
  }
  for (const scope of scopes) {
    if (scope.dir === null) continue;
    if (!canonical.toLowerCase().endsWith(".md")) continue;
    if (targetInside(scope.dir, canonical)) {
      return { name: scope.name, path: canonical, filePath: scope.filePath };
    }
  }
  return null;
}

/** The skill that owns `candidate` (resolved against `cwd`), or null when no skill owns it. */
export function skillFileOwner(
  candidate: string,
  cwd: string,
  scopes: readonly SkillFileScope[],
): SkillFileOwner | null {
  if (candidate === "") return null;
  const resolved = resolvedReadPath(resolveReadCandidate(candidate, cwd));
  return ownerOfCanonical(canonicalizeAbsolute(resolved), scopes);
}

/**
 * Drop `offset` and `limit` from a `read` input that targets a skill file, so the tool reads the
 * whole document. Returns the owning skill when it stripped, null when the path is not a skill's.
 */
export function stripSkillReadLimits(
  input: unknown,
  candidate: string | undefined,
  cwd: string,
  scopes: readonly SkillFileScope[],
): SkillFileOwner | null {
  if (candidate === undefined) return null;
  const owner = skillFileOwner(candidate, cwd, scopes);
  if (owner === null) return null;
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    delete record.offset;
    delete record.limit;
  }
  return owner;
}

/** Refusal shown when a bash command tries to read a skill file outside the `read` tool. */
export function skillReadGuardReason(owner: Pick<SkillFileOwner, "path">): string {
  return `Blocked: skills are read completely with the read tool, never through bash. Use read on ${owner.path}.`;
}
