/**
 * Toggle engine for the Content Quality hooks: the per-repository
 * marker that turns automatic edit/write feedback on or off, stored as ONE
 * managed comment line in the repository's common git `info/exclude` (resolved
 * through Git, so linked worktrees share it; never a tracked `.gitignore`,
 * never a global excludes file). The line is a harmless comment for Git either
 * way; no marker means `never` and the resolved config decides.
 *
 * Every expected failure (outside a Git repository, a failed write) returns a
 * result object instead of throwing, mirroring `lib/odd-tracked.ts`; a failed
 * write best-effort restores the pre-write snapshot of the exclude file.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  type LocalExcludeGitRunner,
  readLocalExcludeContent,
  restoreLocalExcludeContent,
} from "../git/local-exclude.ts";
import type { GitResult, RunGitOptions } from "../git/runner.ts";
import { runGit as defaultRunGit } from "../git/runner.ts";

/** The managed marker line that turns the hooks on for this repository. */
export const CONTENT_QUALITY_EXCLUDE_MARKER_ON = "# pi-workspaces content-quality: on";
/** The managed marker line that turns the hooks off for this repository. */
export const CONTENT_QUALITY_EXCLUDE_MARKER_OFF = "# pi-workspaces content-quality: off";

export type ContentQualityToggleState = "on" | "off" | "never";

export interface ContentQualityToggleRead {
  state: ContentQualityToggleState;
  excludePath?: string | undefined;
  /** True when `cwd` is not inside a Git work tree (nothing was read or written). */
  notGit?: true | undefined;
}

export interface ContentQualityToggleResult {
  ok: boolean;
  action: "on" | "off" | "reset";
  state: ContentQualityToggleState;
  message: string;
  excludePath?: string | undefined;
  notGit?: true | undefined;
}

export interface ContentQualityToggleOptions {
  runGit?: LocalExcludeGitRunner | undefined;
}

type Runner = (cwd: string, args: readonly string[], options?: RunGitOptions) => Promise<GitResult>;

const MARKERS: Readonly<Record<"on" | "off", string>> = {
  on: CONTENT_QUALITY_EXCLUDE_MARKER_ON,
  off: CONTENT_QUALITY_EXCLUDE_MARKER_OFF,
};

function isMarkerLine(line: string): "on" | "off" | null {
  const trimmed = line.trim();
  if (trimmed === CONTENT_QUALITY_EXCLUDE_MARKER_ON) return "on";
  if (trimmed === CONTENT_QUALITY_EXCLUDE_MARKER_OFF) return "off";
  return null;
}

/** Split into line segments that each keep their terminator, so joining is byte-identical. */
function splitLineSegments(content: string): string[] {
  const segments: string[] = [];
  let start = 0;
  for (let at = 0; at < content.length; at += 1) {
    if (content[at] === "\n") {
      segments.push(content.slice(start, at + 1));
      start = at + 1;
    }
  }
  if (start < content.length) segments.push(content.slice(start));
  return segments;
}

/** The file's newline style: CRLF when the content uses it anywhere, LF otherwise. */
function newlineStyle(content: string): string {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/** Drop one trailing line terminator (`\r\n` or `\n`) from a segment, when present. */
function withoutTerminator(segment: string): string {
  if (segment.endsWith("\r\n")) return segment.slice(0, -2);
  if (segment.endsWith("\n")) return segment.slice(0, -1);
  return segment;
}

/**
 * The content with every managed marker line removed; all other bytes stay
 * identical. A marker written as the final unterminated line carries the
 * separator newline we added before it (for a file that had no trailing
 * newline), so that separator is removed with it — the original bytes,
 * with or without a final newline, round-trip exactly.
 */
function withoutMarkers(content: string): string {
  const segments = splitLineSegments(content);
  const kept: string[] = [];
  for (let at = 0; at < segments.length; at += 1) {
    const segment = segments[at] ?? "";
    if (isMarkerLine(segment) !== null) {
      const isLast = at === segments.length - 1;
      const unterminated = !segment.endsWith("\n");
      if (isLast && unterminated) {
        const previous = kept.at(-1);
        if (previous !== undefined) kept[kept.length - 1] = withoutTerminator(previous);
      }
      continue;
    }
    kept.push(segment);
  }
  return kept.join("");
}

/**
 * The content with the managed marker for `value` present exactly once, as
 * the last line in the file's newline style. When the base has no trailing
 * newline, the separator before the marker is part of the managed block
 * and the marker itself stays unterminated (see {@link withoutMarkers}).
 */
function withMarker(content: string, value: "on" | "off"): string {
  const base = withoutMarkers(content);
  const line = MARKERS[value];
  if (base === "") return `${line}\n`;
  const style = newlineStyle(base);
  return base.endsWith("\n") ? `${base}${line}${style}` : `${base}${style}${line}`;
}

/**
 * Resolve the common-dir `info/exclude` path for `cwd` through Git
 * (`git rev-parse --git-common-dir`, resolved against `cwd` when relative),
 * so linked worktrees resolve to the same shared file. `null` outside a
 * Git repository (or when Git cannot answer).
 */
export async function resolveCommonExcludePath(
  cwd: string,
  options: ContentQualityToggleOptions = {},
): Promise<string | null> {
  const runGit: Runner = options.runGit ?? defaultRunGit;
  let result: GitResult;
  try {
    result = await runGit(cwd, ["rev-parse", "--git-common-dir"], { allowFailure: true });
  } catch {
    return null;
  }
  const commonDir = result.stdout.trim();
  if (result.code !== 0 || commonDir === "") return null;
  const absolute = isAbsolute(commonDir) ? resolve(commonDir) : resolve(cwd, commonDir);
  return join(absolute, "info", "exclude");
}

/** Read the per-repository marker for `cwd`; no marker is `never`, outside Git is `never` + `notGit`. */
export async function readContentQualityToggle(
  cwd: string,
  options: ContentQualityToggleOptions = {},
): Promise<ContentQualityToggleRead> {
  const excludePath = await resolveCommonExcludePath(cwd, options);
  if (excludePath === null) return { state: "never", notGit: true };
  let content: string | null;
  try {
    content = await readLocalExcludeContent(excludePath);
  } catch {
    return { state: "never", excludePath };
  }
  if (content === null) return { state: "never", excludePath };
  let state: ContentQualityToggleState = "never";
  for (const line of content.split("\n")) {
    const marker = isMarkerLine(line);
    if (marker !== null) state = marker;
  }
  return { state, excludePath };
}

/**
 * The effective hooks state: a per-repository marker wins in both directions;
 * with no marker the user-wide default (when set) decides, and with neither
 * the resolved config decides (built-in default off, so a global/project
 * `contentQuality.enabled` is what turns it on).
 */
export function effectiveHooksEnabled(input: {
  marker: ContentQualityToggleState;
  configEnabled: boolean;
  globalDefault?: boolean | null;
}): boolean {
  if (input.marker === "on") return true;
  if (input.marker === "off") return false;
  if (typeof input.globalDefault === "boolean") return input.globalDefault;
  return input.configEnabled === true;
}

const CONTENT_QUALITY_GLOBAL_FILE_NAME = "pi-workspaces-content-quality.json";
const CONTENT_QUALITY_GLOBAL_FILE_ENV = "PI_WORKSPACES_CONTENT_QUALITY_FILE";
const PI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** Absolute path of the user-wide default file: explicit env override, else Pi's agent dir. */
export function contentQualityGlobalFile(): string {
  const explicit = process.env[CONTENT_QUALITY_GLOBAL_FILE_ENV];
  if (typeof explicit === "string" && explicit.trim().length > 0) return explicit.trim();
  const agentDir = process.env[PI_AGENT_DIR_ENV];
  const dir =
    typeof agentDir === "string" && agentDir.trim().length > 0
      ? agentDir.trim()
      : join(homedir(), ".pi", "agent");
  return join(dir, CONTENT_QUALITY_GLOBAL_FILE_NAME);
}

/** The user-wide default, or null when no valid global file exists. Never throws. */
export function readGlobalContentQualityDefault(): boolean | null {
  try {
    const parsed = JSON.parse(readFileSync(contentQualityGlobalFile(), "utf8")) as {
      enabled?: unknown;
    } | null;
    return typeof parsed?.enabled === "boolean" ? parsed.enabled : null;
  } catch {
    return null;
  }
}

/** Write `content` to a unique temp sibling and rename it over `path`, so readers never see a partial file. */
function writeFileAtomicSync(path: string, content: string): void {
  const tempPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx" });
    renameSync(tempPath, path);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The temp sibling may never have been created.
    }
    throw error;
  }
}

/** Persist the user-wide default hooks state and return it. Throws on a write failure. */
export function setGlobalContentQualityDefault(enabled: boolean): boolean {
  const file = contentQualityGlobalFile();
  mkdirSync(dirname(file), { recursive: true });
  const value = enabled === true;
  writeFileAtomicSync(file, `${JSON.stringify({ enabled: value })}\n`);
  return value;
}

async function writeMarkerContent(excludePath: string, content: string): Promise<void> {
  await mkdir(dirname(excludePath), { recursive: true });
  const tempPath = `${excludePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tempPath, content, { encoding: "latin1", flag: "wx" });
    await rename(tempPath, excludePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function notGitResult(action: ContentQualityToggleResult["action"]): ContentQualityToggleResult {
  return {
    ok: false,
    action,
    state: "never",
    message: "content-quality: not a git repository; nothing was changed",
    notGit: true,
  };
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}

/** Write `value`'s marker for the repository at `cwd` (appended or replacing ours, exactly once). */
export async function setContentQualityToggle(
  cwd: string,
  value: "on" | "off",
  options: ContentQualityToggleOptions = {},
): Promise<ContentQualityToggleResult> {
  const excludePath = await resolveCommonExcludePath(cwd, options);
  if (excludePath === null) return notGitResult(value);
  let contentBefore: string | null;
  try {
    contentBefore = await readLocalExcludeContent(excludePath);
  } catch (error) {
    return {
      ok: false,
      action: value,
      state: "never",
      message: `content-quality: could not read info/exclude: ${firstLine(error instanceof Error ? error.message : String(error))}`,
      excludePath,
    };
  }
  try {
    await writeMarkerContent(excludePath, withMarker(contentBefore ?? "", value));
  } catch (error) {
    let restoredNote = "the previous marker was restored";
    try {
      await restoreLocalExcludeContent(excludePath, contentBefore);
    } catch {
      restoredNote = "check info/exclude";
    }
    return {
      ok: false,
      action: value,
      state: "never",
      message: `content-quality: could not turn hooks ${value}: ${firstLine(error instanceof Error ? error.message : String(error))}; ${restoredNote}`,
      excludePath,
    };
  }
  return {
    ok: true,
    action: value,
    state: value,
    message:
      value === "on"
        ? "content-quality: hooks on for this repository (per-repo marker on; overrides config)"
        : "content-quality: hooks off for this repository (per-repo marker off; overrides config)",
    excludePath,
  };
}

/** Remove only our managed marker line for the repository at `cwd`, leaving the rest byte-identical. */
export async function clearContentQualityToggle(
  cwd: string,
  options: ContentQualityToggleOptions = {},
): Promise<ContentQualityToggleResult> {
  const excludePath = await resolveCommonExcludePath(cwd, options);
  if (excludePath === null) return notGitResult("reset");
  let contentBefore: string | null;
  try {
    contentBefore = await readLocalExcludeContent(excludePath);
  } catch (error) {
    return {
      ok: false,
      action: "reset",
      state: "never",
      message: `content-quality: could not read info/exclude: ${firstLine(error instanceof Error ? error.message : String(error))}`,
      excludePath,
    };
  }
  if (contentBefore === null || withoutMarkers(contentBefore) === contentBefore) {
    return {
      ok: true,
      action: "reset",
      state: "never",
      message: "content-quality: no per-repo marker; hooks follow config",
      excludePath,
    };
  }
  try {
    await writeMarkerContent(excludePath, withoutMarkers(contentBefore));
  } catch (error) {
    let restoredNote = "the previous marker was restored";
    try {
      await restoreLocalExcludeContent(excludePath, contentBefore);
    } catch {
      restoredNote = "check info/exclude";
    }
    return {
      ok: false,
      action: "reset",
      state: "never",
      message: `content-quality: could not clear the per-repo marker: ${firstLine(error instanceof Error ? error.message : String(error))}; ${restoredNote}`,
      excludePath,
    };
  }
  return {
    ok: true,
    action: "reset",
    state: "never",
    message: "content-quality: per-repo marker cleared; hooks follow config",
    excludePath,
  };
}
