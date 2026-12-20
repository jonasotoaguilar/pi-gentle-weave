/**
 * Layer planning for the chained-PR core.
 *
 * One conventional commit becomes one layer branch named
 * `type/slug(description)` (branch-pr regex). Layers are created at
 * cumulative SHAs by the orchestrator; this module only plans names and
 * carries commit metadata. It never regroups commits and never applies
 * any changed-line budget (S4): slicing by lines belongs to the earlier
 * commit step, not here.
 */

import {
  type CommitType,
  isParsedCommit,
  type ParsedCommit,
  parseCommits,
  type RawCommitInput,
} from "./commits.ts";

export type LayerCommitInput = RawCommitInput | ParsedCommit;

/** Branch names for layers must match this (branch-pr). */
export const LAYER_BRANCH_RE =
  /^(feat|fix|chore|docs|style|refactor|perf|test|build|ci|revert)\/[a-z0-9._-]+$/;

/** Slug used when a description yields nothing usable. */
export const FALLBACK_SLUG = "changes";

export interface Layer {
  /** 0-based position in the chain. */
  index: number;
  /** 1-based position in the chain (for display: "Position N of M"). */
  position: number;
  /** Layer branch name, e.g. `feat/add-the-core`. */
  branch: string;
  /** Commit subject, used as the PR title. */
  title: string;
  /** Branch the commits were taken from. */
  sourceBranch: string;
  commit: ParsedCommit;
  sha: string;
  type: CommitType;
  scope: string | null;
  breaking: boolean;
  description: string;
}

/**
 * Slugify a commit description: lowercase, every run of characters
 * outside `a-z0-9._-` becomes `-`, repeated `-` collapse, and `-`, `.`,
 * `_` are trimmed from both ends. Empty results fall back to
 * {@link FALLBACK_SLUG} so the branch name always matches the regex.
 */
export function slugifyDescription(description: string): string {
  const slug = description
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+/, "")
    .replace(/[-._]+$/, "");
  return slug.length > 0 ? slug : FALLBACK_SLUG;
}

/** Base (pre-dedupe) layer branch name for a commit type + description. */
export function layerBranchName(type: CommitType, description: string): string {
  return `${type}/${slugifyDescription(description)}`;
}

function dedupe(collected: Set<string>, base: string): string {
  if (!collected.has(base)) return base;
  let suffix = 2;
  while (collected.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

/**
 * Plan one layer per commit, preserving commit order.
 *
 * Accepts raw `{sha, subject}` commits or already-parsed commits.
 * Refuses chains with fewer than 2 commits (a single PR is enough
 * there) and propagates {@link InvalidCommitsError} rejections for
 * merge or non-conventional commits.
 */
export function planLayers(commits: readonly LayerCommitInput[], sourceBranch: string): Layer[] {
  if (sourceBranch.trim().length === 0) {
    throw new Error("chained PR source branch must not be empty");
  }
  if (commits.length < 2) {
    throw new Error(
      `branch "${sourceBranch}" has only ${commits.length} commit(s); ` +
        "a chained PR needs at least 2 commits — use a single PR for a single-commit branch",
    );
  }
  const raw: RawCommitInput[] = [];
  for (const commit of commits) {
    if (!isParsedCommit(commit)) raw.push(commit);
  }
  // Raw commits go through the collecting parser so every offender is
  // named; already-parsed commits are trusted (they passed it once).
  const queue = [...parseCommits(raw)];
  const ordered: ParsedCommit[] = commits.map((commit) => {
    const parsed = isParsedCommit(commit) ? commit : (queue.shift() as ParsedCommit);
    // Normalize the carried body so every layer commit has one.
    return parsed.body ? parsed : { ...parsed, body: parsed.body ?? "" };
  });

  const used = new Set<string>();
  return ordered.map((commit, index) => {
    const branch = dedupe(used, layerBranchName(commit.type, commit.description));
    used.add(branch);
    if (!LAYER_BRANCH_RE.test(branch)) {
      throw new Error(`internal error: layer branch "${branch}" does not match branch-pr naming`);
    }
    return {
      index,
      position: index + 1,
      branch,
      title: commit.subject,
      sourceBranch,
      commit,
      sha: commit.sha,
      type: commit.type,
      scope: commit.scope,
      breaking: commit.breaking,
      description: commit.description,
    };
  });
}
