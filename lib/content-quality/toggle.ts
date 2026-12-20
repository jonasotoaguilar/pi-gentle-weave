/**
 * Toggle engine for the Content Quality hooks (T13, S1/S11): the per-repository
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

import { mkdir, writeFile } from "node:fs/promises";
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

/** The content with every managed marker line removed; all other lines stay byte-identical. */
function withoutMarkers(content: string): string {
  return content
    .split("\n")
    .filter((line) => isMarkerLine(line) === null)
    .join("\n");
}

/** The content with the managed marker for `value` present exactly once (appended at the end). */
function withMarker(content: string, value: "on" | "off"): string {
  const base = withoutMarkers(content);
  const line = MARKERS[value];
  if (base === "") return `${line}\n`;
  return base.endsWith("\n") ? `${base}${line}\n` : `${base}\n${line}\n`;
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
 * with no marker the resolved config decides (built-in default off, so a
 * global/project `contentQuality.enabled` is what turns it on).
 */
export function effectiveHooksEnabled(input: {
  marker: ContentQualityToggleState;
  configEnabled: boolean;
}): boolean {
  if (input.marker === "on") return true;
  if (input.marker === "off") return false;
  return input.configEnabled === true;
}

async function writeMarkerContent(excludePath: string, content: string): Promise<void> {
  await mkdir(dirname(excludePath), { recursive: true });
  await writeFile(excludePath, content, "latin1");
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
