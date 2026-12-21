/**
 * The `/pr-strategy` mode (S10/S11): which strategy `pr_publish` may use.
 *
 * Four modes — `ask` (default), `single-pr`, `stacked-main`, `feature-main` —
 * persisted durably per repository as a small JSON file in the repository's
 * git common dir (`pi-workspaces-pr-strategy.json`), so every worktree of
 * the same repository shares the choice. Reads never throw: an absent,
 * unreadable, or malformed file (or a cwd that is not a git repository)
 * yields the default `ask`. Writes throw only when the repository cannot be
 * resolved or the file cannot be written, so the command can report it.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { ChainStrategy } from "./body.ts";

export const PR_STRATEGY_MODES = ["ask", "single-pr", "stacked-main", "feature-main"] as const;

export type PrStrategyMode = (typeof PR_STRATEGY_MODES)[number];

export const DEFAULT_PR_STRATEGY_MODE: PrStrategyMode = "ask";

const MODE_FILE_NAME = "pi-workspaces-pr-strategy.json";

/** Whether `value` names one of the four pr-strategy modes. */
export function isPrStrategyMode(value: unknown): value is PrStrategyMode {
  return typeof value === "string" && (PR_STRATEGY_MODES as readonly string[]).includes(value);
}

/** The one-line active-mode surface: exactly `mode active: <mode>` (S11 round 7 — the mode name only; the pr-strategy skill holds the decision rule). */
export function prStrategyModeLine(mode: PrStrategyMode): string {
  return `mode active: ${mode}`;
}

function gitCommonDir(cwd: string): string | null {
  try {
    const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      timeout: 5000,
    });
    if (result.status !== 0) return null;
    const dir = (result.stdout ?? "").trim();
    // Never trust a non-absolute or nonexistent answer: some git builds
    // echo unknown rev-parse flags instead of resolving them.
    if (dir.length === 0 || !isAbsolute(dir)) return null;
    return statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

/** Absolute path of the per-repository mode file, or null outside a git repository. */
export function prStrategyModeFile(cwd: string): string | null {
  const commonDir = gitCommonDir(cwd);
  return commonDir === null ? null : join(commonDir, MODE_FILE_NAME);
}

/** The active mode for `cwd`; `ask` when absent, unreadable, or malformed. Never throws. */
export function getPrStrategyMode(cwd: string): PrStrategyMode {
  try {
    const file = prStrategyModeFile(cwd);
    if (file === null) return DEFAULT_PR_STRATEGY_MODE;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { mode?: unknown } | null;
    return isPrStrategyMode(parsed?.mode) ? parsed.mode : DEFAULT_PR_STRATEGY_MODE;
  } catch {
    return DEFAULT_PR_STRATEGY_MODE;
  }
}

/**
 * Persist `mode` for the repository containing `cwd` and return the stored
 * mode. Throws when `cwd` is not inside a git repository or the file cannot
 * be written.
 */
export function setPrStrategyMode(cwd: string, mode: PrStrategyMode): PrStrategyMode {
  if (!isPrStrategyMode(mode)) {
    throw new Error(
      `pr-strategy: unknown mode "${String(mode)}". Valid modes: ${PR_STRATEGY_MODES.join(", ")}`,
    );
  }
  const file = prStrategyModeFile(cwd);
  if (file === null) {
    throw new Error("pr-strategy: not a git repository; the mode was not changed");
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ mode })}\n`, "utf8");
  return mode;
}

/**
 * Chain-candidate facts for one branch, computed by the caller from the
 * same diff stats preflight uses (commit count plus authored changed
 * lines, lockfiles excluded). `candidate` is `>2 commits AND >400 lines`.
 */
export interface ChainCandidacy {
  candidate: boolean;
  commitCount: number;
  authoredLines: number;
}

/** Whether a branch is a chain candidate: > 2 commits AND > 400 authored changed lines. */
export function isChainCandidate(commitCount: number, authoredLines: number): boolean {
  return commitCount > 2 && authoredLines > 400;
}

/**
 * The refusal for a build `strategy` that contradicts the active `mode`, or
 * `null` when the strategy is allowed. The message names the active mode and
 * how to change it. `ask` accepts every strategy; a chain mode also accepts
 * `single-pr` for a branch that is not a chain candidate.
 *
 * When `candidacy` is supplied and the branch is not a chain candidate, a
 * chain strategy is refused in every mode that would otherwise allow it:
 * chain modes point at `single-pr` (the non-candidate path) and `ask` names
 * the candidate rule. Conversely, a proven chain candidate submitted as
 * `single-pr` is refused in a chain mode (`stacked-main`/`feature-main`),
 * naming that mode's chain strategy; `single-pr` stays allowed there for
 * non-candidates and in `ask`/`single-pr` for every branch. Omitting
 * `candidacy` keeps the mode-only check (no candidate facts available).
 */
export function strategyRefusalForMode(
  mode: PrStrategyMode,
  strategy: ChainStrategy,
  candidacy?: ChainCandidacy,
): string | null {
  const allowed =
    mode === "ask" ||
    (mode === "single-pr" && strategy === "single-pr") ||
    ((mode === "stacked-main" || mode === "feature-main") && strategy === "single-pr") ||
    (mode === "stacked-main" && strategy === "stacked-to-main") ||
    (mode === "feature-main" && strategy === "feature-branch-chain");
  const counts =
    candidacy === undefined
      ? ""
      : ` branch is not a chain candidate (${candidacy.commitCount} commits, ${candidacy.authoredLines} authored changed lines; a candidate requires >2 commits AND >400 authored changed lines, lockfiles excluded).`;
  if (allowed && candidacy !== undefined && !candidacy.candidate && strategy !== "single-pr") {
    if (mode === "ask") {
      return (
        `strategy "${strategy}" refused in mode active: ask: a chain requires a chain candidate ` +
        `(>2 commits AND >400 authored changed lines, lockfiles excluded);${counts} ` +
        `Non-candidates go single-pr directly: use strategy "single-pr" (squash to one commit if needed), ` +
        `or change the mode with /pr-strategy (valid modes: ${PR_STRATEGY_MODES.join(", ")}).`
      );
    }
    if (mode === "stacked-main" || mode === "feature-main") {
      return (
        `strategy "${strategy}" contradicts the active pr-strategy mode ` +
        `(${prStrategyModeLine(mode)}):${counts} ` +
        `In "${mode}" mode a non-candidate uses single-pr: use strategy "single-pr" (squash to one commit if needed). ` +
        `Change the mode with /pr-strategy (valid modes: ${PR_STRATEGY_MODES.join(", ")}) or choose a strategy the mode allows.`
      );
    }
    // `single-pr` mode already refused every chain above; fall through.
  }
  if (
    candidacy !== undefined &&
    candidacy.candidate &&
    strategy === "single-pr" &&
    (mode === "stacked-main" || mode === "feature-main")
  ) {
    const chainStrategy = mode === "stacked-main" ? "stacked-to-main" : "feature-branch-chain";
    return (
      `strategy "single-pr" contradicts the active pr-strategy mode ` +
      `(${prStrategyModeLine(mode)}): this branch is a proven chain candidate ` +
      `(${candidacy.commitCount} commits, ${candidacy.authoredLines} authored changed lines; ` +
      `a candidate requires >2 commits AND >400 authored changed lines, lockfiles excluded), ` +
      `so in "${mode}" mode a chain candidate must use "${chainStrategy}". ` +
      `Change the mode with /pr-strategy (valid modes: ${PR_STRATEGY_MODES.join(", ")}) ` +
      `or choose a strategy the mode allows.`
    );
  }
  if (allowed) return null;
  return (
    `strategy "${strategy}" contradicts the active pr-strategy mode ` +
    `(${prStrategyModeLine(mode)}). Change the mode with /pr-strategy ` +
    `(valid modes: ${PR_STRATEGY_MODES.join(", ")}) or choose a strategy the mode allows.`
  );
}
