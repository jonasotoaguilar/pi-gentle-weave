/**
 * Chained-PR orchestration: publish only.
 *
 * `publishChain` turns one source branch's conventional commits into one
 * layer branch per commit (created at cumulative SHAs recreated without
 * the transient `Risk:` trailer, no checkout/rebase/cherry-pick), publishes
 * the chain with `gh stack` when available or plain `gh` otherwise (`gh
 * stack` exit 9 = stacked PRs disabled also falls back to plain `gh`), then
 * applies labels and writes per-layer PR bodies in a second pass. The
 * outcome reports the backend used (`gh-stack` or `gh`). Later fixes on
 * published PRs are plain commits pushed with `git`/`gh` (see the
 * pr-strategy skill); this module never rewrites existing PR bodies. It
 * returns structured outcomes and never throws for expected repository/`gh`
 * failures (exit 3 = conflict). Processes run only through the injectable
 * {@link ChainRunner}.
 */

import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  type ChainStrategy,
  type CheckInput,
  type ChecklistSection,
  checklistItemTexts,
  extractChecklistSections,
  type FileStat,
  findPullRequestTemplate,
  type LayerBodyLayer,
  normalizeChainBody,
  renderChecklistSections,
  renderLayerBody,
  renderSinglePrBody,
  renderTrackerBody,
} from "./body.ts";
import { COMMIT_TYPES, type CommitType, InvalidCommitsError, parseCommits } from "./commits.ts";
import { hasRiskTrailer, missingDescriptionSections, stripRiskTrailer } from "./description.ts";
import { pickLabel } from "./labels.ts";
import { type Layer, planLayers } from "./layers.ts";
import { type ChainRunner, defaultChainRunner, type RunResult } from "./runner.ts";

export interface PublishChainInput {
  cwd: string;
  /**
   * Optional worktree path where the branch lives. When provided,
   * every git/gh operation runs from that path after validating it is a
   * worktree of the same repository as `cwd`. When omitted, operations
   * run from `cwd` exactly as before.
   */
  workspace?: string;
  /** Branch whose commits become the chain. */
  branch: string;
  strategy: ChainStrategy;
  /** Optional linked issue; referenced only from the main PR. */
  issue?: number;
  /** Override for the verified default branch (e.g. gitflow `dev`). */
  base?: string;
  /** Repo-template checklist items to mark on the main PR only. */
  checks?: readonly CheckInput[];
  /**
   * Whole-chain body: exactly two non-empty sections `[whatAndWhy, tested]`.
   * Mandatory for `single-pr` and `feature-branch-chain`; optional and
   * ignored for `stacked-to-main`.
   */
  body?: readonly [string, string];
  /**
   * Whether `gh stack` is available in this environment. Omitted means
   * "attempt `gh stack`" (the extension always passes the probed value);
   * `false` publishes chains with plain `gh` (push layer branches, one
   * `gh pr create --base <previous layer>` per layer, bottom-up).
   */
  ghStackAvailable?: boolean;
  runner?: ChainRunner;
}

/** Backend that published the chain: `gh stack`, or plain `gh`. */
export type PublishBackend = "gh-stack" | "gh";

export interface ChainPrSummary {
  number: number;
  branch: string;
  title: string;
  draft?: boolean | undefined;
}

export interface ChainOutcome {
  ok: boolean;
  action: "publish";
  strategy?: ChainStrategy;
  branch?: string;
  base?: string;
  /** Backend that published the PRs (`gh-stack`, or plain `gh`). */
  backend?: PublishBackend | undefined;
  /** Exit code of the failing `gh stack` call (9 disabled, 3 conflict). */
  code?: number;
  conflict?: boolean;
  recommendation?: "single-pr";
  error?: string;
  mainPr?: { number: number; branch: string } | null;
  trackerPr?: { number: number; branch: string } | null;
  prs: ChainPrSummary[];
  draftFallback?: boolean | undefined;
  warnings: string[];
}

/** Compact, token-frugal text summary of an outcome (no bodies, no logs). */
export function formatChainOutcome(outcome: ChainOutcome): string {
  const lines: string[] = [];
  const head = outcome.ok ? "ok" : "failed";
  lines.push(
    `${head} ${outcome.action}${outcome.strategy ? ` ${outcome.strategy}` : ""}` +
      `${outcome.mainPr ? ` main=#${outcome.mainPr.number} (${outcome.mainPr.branch})` : ""}` +
      `${outcome.code !== undefined ? ` code=${outcome.code}` : ""}`,
  );
  if (outcome.backend !== undefined) {
    lines.push(`backend: ${outcome.backend === "gh-stack" ? "gh stack" : "gh"}`);
  }
  for (const pr of outcome.prs) {
    lines.push(`#${pr.number} ${pr.branch}${pr.draft ? " (draft)" : ""} ${pr.title}`);
  }
  if (outcome.draftFallback) lines.push("draft fallback: PRs created as drafts");
  if (!outcome.ok && outcome.error) lines.push(`error: ${singleLine(outcome.error)}`);
  if (outcome.recommendation) lines.push(`recommendation: ${outcome.recommendation}`);
  if (outcome.warnings.length > 0) {
    lines.push(`warnings: ${outcome.warnings.map(singleLine).join("; ")}`);
  }
  return lines.join("\n");
}

/** Alias for {@link formatChainOutcome}. */
export const summarizeChainOutcome = formatChainOutcome;

function singleLine(value: string): string {
  return value.replace(/\s*\n\s*/g, " ").trim();
}

/** Last non-empty lines of stderr/stdout, bounded for compact outcomes. */
function tail(text: string, maxChars = 500): string {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const joined = lines.slice(-4).join("\n");
  return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined;
}

function failure(
  action: ChainOutcome["action"],
  partial: Partial<ChainOutcome>,
  error: string,
): ChainOutcome {
  return {
    ok: false,
    action,
    prs: [],
    warnings: [],
    ...partial,
    error,
  };
}

/** Handle the typed `gh stack` conflict exit: 3 -> conflict outcome. */
function stackFailure(
  action: ChainOutcome["action"],
  partial: Partial<ChainOutcome>,
  phase: string,
  result: RunResult,
): ChainOutcome | null {
  const detail = tail(result.stderr || result.stdout);
  if (result.code === 3) {
    return failure(
      action,
      { ...partial, code: 3, conflict: true },
      `gh stack ${phase} failed: conflict (exit 3). Resolve the conflict or abort the rebase, ` +
        `then retry.${detail ? ` ${detail}` : ""}`,
    );
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** `gh stack view --json` shape (bottom-to-top branches). */
interface StackViewBranch {
  name: string;
  head?: string | undefined;
  base?: string | undefined;
  prNumber?: number | undefined;
  prDraft?: boolean | undefined;
}

interface StackView {
  trunk: string;
  currentBranch: string;
  branches: StackViewBranch[];
}

function parseStackView(text: string): StackView | null {
  const root = asRecord(parseJson(text));
  if (!root || !Array.isArray(root.branches)) return null;
  const branches: StackViewBranch[] = [];
  for (const raw of root.branches) {
    const rec = asRecord(raw);
    if (!rec || typeof rec.name !== "string") continue;
    const pr = asRecord(rec.pr);
    const number = typeof pr?.number === "number" ? pr.number : undefined;
    const draft =
      typeof pr?.isDraft === "boolean"
        ? pr.isDraft
        : typeof pr?.draft === "boolean"
          ? pr.draft
          : undefined;
    branches.push({
      name: rec.name,
      head: typeof rec.head === "string" ? rec.head : undefined,
      base: typeof rec.base === "string" ? rec.base : undefined,
      prNumber: number !== undefined && number !== 0 ? number : undefined,
      prDraft: draft,
    });
  }
  return {
    trunk: typeof root.trunk === "string" ? root.trunk : "",
    currentBranch: typeof root.currentBranch === "string" ? root.currentBranch : "",
    branches,
  };
}

function parsePrNumberFromCreate(result: RunResult): number | null {
  const urlMatch = /\/pull\/(\d+)/.exec(result.stdout);
  if (urlMatch?.[1]) return Number(urlMatch[1]);
  const line = result.stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /^#?\d+$/.test(l));
  return line ? Number(line.replace(/^#/, "")) : null;
}

function humanizeSlug(slug: string): string {
  return slug.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Deterministic tracker PR title: the source branch's type/slug when it
 * looks like `<type>/<slug>` (or `feature/<slug>`), else the first layer's
 * type plus the humanized branch name.
 */
export function deriveTrackerTitle(branch: string, layers: readonly Layer[]): string {
  const slash = branch.indexOf("/");
  let type: string = layers[0]?.type ?? "feat";
  let slug = branch;
  if (slash > 0) {
    const prefix = branch.slice(0, slash);
    const rest = branch.slice(slash + 1);
    if ((COMMIT_TYPES as readonly string[]).includes(prefix)) {
      type = prefix;
      slug = rest;
    } else if (prefix === "feature") {
      type = "feat";
      slug = rest;
    } else {
      slug = rest;
    }
  }
  const humanized = humanizeSlug(slug) || humanizeSlug(branch);
  return `${type}: ${humanized}`;
}

/**
 * Tracker anchor commit message: a bare subject. The anchor is one empty
 * commit ahead of base (same tree) so GitHub accepts the tracker PR;
 * publish renders the chain body straight onto the tracker PR and does
 * not persist it in the commit.
 */
function anchorCommitMessage(branch: string): string {
  return `chore: start ${branch} chain tracker`;
}

interface CommitRewriteMeta {
  sha: string;
  tree: string;
  authorName: string;
  authorEmail: string;
  authorDate: string;
  committerName: string;
  committerEmail: string;
  committerDate: string;
  message: string;
}

/**
 * Rewrite branch commits without the transient `Risk:` trailer:
 * each commit is recreated with `git commit-tree` over its original tree
 * with the previous rewritten commit as parent, preserving author and
 * committer identity and dates, the subject, and every body section.
 * A commit whose message carries no `Risk:` trailer keeps its SHA, so
 * re-running the rewrite over an already-clean chain is a no-op and
 * deterministic (identical inputs yield identical SHAs). Only commit
 * objects are created here; no ref (branch or PR) is mutated.
 */
async function rewriteCommitsWithoutRisk(
  runner: ChainRunner,
  cwd: string,
  parentSha: string,
  metas: readonly CommitRewriteMeta[],
): Promise<{ sha: string; body: string }[]> {
  const rewritten: { sha: string; body: string }[] = [];
  let parent = parentSha;
  for (const meta of metas) {
    const cleaned = stripRiskTrailer(meta.message);
    const original = meta.message.replace(/\n+$/, "");
    const bodyOf = (message: string): string => {
      const newline = message.indexOf("\n");
      if (newline < 0) return "";
      const rest = message.slice(newline + 1);
      return rest.startsWith("\n") ? rest.slice(1) : rest;
    };
    if (cleaned === original) {
      rewritten.push({ sha: meta.sha, body: bodyOf(meta.message) });
      parent = meta.sha;
      continue;
    }
    const created = await runner.git(["commit-tree", meta.tree, "-p", parent, "-m", cleaned], cwd, {
      GIT_AUTHOR_NAME: meta.authorName,
      GIT_AUTHOR_EMAIL: meta.authorEmail,
      GIT_AUTHOR_DATE: meta.authorDate,
      GIT_COMMITTER_NAME: meta.committerName,
      GIT_COMMITTER_EMAIL: meta.committerEmail,
      GIT_COMMITTER_DATE: meta.committerDate,
    });
    const sha = created.code === 0 ? created.stdout.trim() : "";
    if (created.code !== 0 || !sha) {
      throw new Error(
        `failed to strip the Risk trailer from commit ${meta.sha}: ${tail(created.stderr)}`,
      );
    }
    rewritten.push({ sha, body: bodyOf(cleaned) });
    parent = sha;
  }
  return rewritten;
}

/** Diff stats for one file range: numstat merged with name-status. */
async function diffStats(
  runner: ChainRunner,
  cwd: string,
  fromSha: string,
  toSha: string,
  warnings: string[],
): Promise<FileStat[]> {
  const numstat = await runner.git(["diff", "--numstat", fromSha, toSha], cwd);
  const nameStatus = await runner.git(["diff", "--name-status", fromSha, toSha], cwd);
  if (numstat.code !== 0 && nameStatus.code !== 0) {
    warnings.push(
      `diff stats failed for ${fromSha.slice(0, 7)}..${toSha.slice(0, 7)}: ${tail(numstat.stderr || nameStatus.stderr)}`,
    );
    return [];
  }
  const byPath = new Map<string, FileStat>();
  const order: string[] = [];
  const ensure = (path: string, status: string): FileStat => {
    const existing = byPath.get(path);
    if (existing) {
      if (status) existing.status = status;
      return existing;
    }
    const stat: FileStat = { path, status, additions: 0, deletions: 0 };
    byPath.set(path, stat);
    order.push(path);
    return stat;
  };
  if (numstat.code === 0) {
    for (const line of numstat.stdout.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const addRaw = parts[0] ?? "";
      const delRaw = parts[1] ?? "";
      const path = parts.slice(2).join("\t");
      const stat = ensure(path, "");
      stat.additions = addRaw === "-" ? 0 : Number(addRaw) || 0;
      stat.deletions = delRaw === "-" ? 0 : Number(delRaw) || 0;
    }
  }
  if (nameStatus.code === 0) {
    for (const line of nameStatus.stdout.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const status = (parts[0] ?? "").trim();
      // Renames/copies have 3 fields: status, old path, new path.
      const path = parts.length >= 3 ? (parts[2] ?? "") : (parts[1] ?? "");
      if (path) ensure(path, status || "M");
    }
  }
  return order.map((path) => byPath.get(path) as FileStat);
}

async function writeBody(
  runner: ChainRunner,
  cwd: string,
  prNumber: number,
  body: string,
  tempDir: string,
): Promise<RunResult> {
  const file = join(tempDir, `pr-${prNumber}.md`);
  writeFileSync(file, body, "utf8");
  return runner.gh(["pr", "edit", String(prNumber), "--body-file", file], cwd);
}

function parseLabelNames(text: string): string[] {
  const parsed = parseJson(text);
  const items = Array.isArray(parsed) ? parsed : (asRecord(parsed)?.labels ?? []);
  if (!Array.isArray(items)) return [];
  const names: string[] = [];
  for (const item of items) {
    if (typeof item === "string") names.push(item);
    else {
      const rec = asRecord(item);
      if (typeof rec?.name === "string") names.push(rec.name);
    }
  }
  return names;
}

/** Absolute `git rev-parse --git-common-dir` for `dir`, or null outside a repo. */
async function gitCommonDirAbsolute(runner: ChainRunner, dir: string): Promise<string | null> {
  const res = await runner.git(["rev-parse", "--git-common-dir"], dir);
  if (res.code !== 0) return null;
  const out = res.stdout.trim().split("\n")[0]?.trim() ?? "";
  if (!out) return null;
  const abs = isAbsolute(out) ? out : resolve(dir, out);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Validate `workspace` as a worktree of the same repository as the session
 * `cwd` and return the effective working directory. Throws with a
 * clear error before any mutation when the path does not exist, is not a
 * git worktree, or belongs to a different repository (git common dirs are
 * compared as absolute paths).
 */
export async function validatePublishWorkspace(
  runner: ChainRunner,
  cwd: string,
  workspace: string,
): Promise<string> {
  const target = workspace.trim();
  if (!target) {
    throw new Error(
      `workspace must be a non-empty path to the worktree where the branch lives (or omit workspace to publish from the session cwd "${cwd}")`,
    );
  }
  const wsCommon = await gitCommonDirAbsolute(runner, target);
  const inside =
    wsCommon === null ? null : await runner.git(["rev-parse", "--is-inside-work-tree"], target);
  if (
    wsCommon === null ||
    inside === null ||
    inside.code !== 0 ||
    inside.stdout.trim() !== "true"
  ) {
    throw new Error(
      `workspace "${target}" does not exist or is not a git worktree of this repository (session cwd "${cwd}")`,
    );
  }
  const cwdCommon = await gitCommonDirAbsolute(runner, cwd);
  if (cwdCommon === null) {
    throw new Error(
      `session cwd "${cwd}" is not inside a git work tree, so workspace "${target}" cannot be verified as a worktree of this repository`,
    );
  }
  if (wsCommon !== cwdCommon) {
    throw new Error(
      `workspace "${target}" is not a worktree of this repository (session cwd "${cwd}"): git common dirs differ (${wsCommon} != ${cwdCommon})`,
    );
  }
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

// ---------------------------------------------------------------------------
// publish
// ---------------------------------------------------------------------------

interface PreflightOk {
  base: string;
  baseSha: string;
  remote: string;
  nameWithOwner: string;
  layers: Layer[];
  warnings: string[];
  repoTemplate: string | null;
  checklistSections: ChecklistSection[];
  checks?: readonly CheckInput[] | undefined;
  chainBody?: readonly [string, string] | undefined;
  /** Pre-rewrite tip of the source branch (the commit(s) before Risk stripping). */
  originalHeadSha?: string | undefined;
}

type Preflight = { ok: true; ctx: PreflightOk } | { ok: false; outcome: ChainOutcome };

async function preflight(input: PublishChainInput, runner: ChainRunner): Promise<Preflight> {
  const { cwd, branch, strategy } = input;
  const fail = (error: string, partial: Partial<ChainOutcome> = {}): Preflight => ({
    ok: false,
    outcome: failure("publish", { strategy, branch, ...partial }, error),
  });

  const repo = await runner.git(["rev-parse", "--is-inside-work-tree"], cwd);
  if (repo.code !== 0 || repo.stdout.trim() !== "true") {
    return fail(`not inside a git work tree: ${cwd}`);
  }

  const status = await runner.git(["status", "--porcelain"], cwd);
  if (status.code !== 0) return fail(`git status failed: ${tail(status.stderr)}`);
  if (status.stdout.trim().length > 0) {
    const count = status.stdout.split("\n").filter((l) => l.trim()).length;
    return fail(`worktree is not clean (${count} pending change(s)); commit or stash first`);
  }

  const source = await runner.git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], cwd);
  if (source.code !== 0) return fail(`source branch "${branch}" does not exist locally`);

  // Chain body shape validation happens in preflight, before any
  // branch creation or push, so a malformed body mutates nothing.
  let chainBody: [string, string] | undefined;
  try {
    chainBody = normalizeChainBody(input.body);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if (strategy === "single-pr" && !chainBody) {
    return fail(
      "`body` is mandatory for single-pr: pass exactly two non-empty strings [whatAndWhy, tested] " +
        "describing the whole PR (what changed and why, and how it was tested)",
    );
  }
  if (strategy === "feature-branch-chain" && !chainBody) {
    return fail(
      "`body` is mandatory for feature-branch-chain: pass exactly two non-empty strings " +
        "[whatAndWhy, tested] describing the whole chain (what the total change does and why, " +
        "and how it was tested); it becomes the tracker PR's What and why / How it was tested",
    );
  }

  // Checklist validation happens in preflight, before any branch creation or
  // push: the repo template is read fresh at build time, and unknown items
  // fail listing the available ones.
  const repoTemplate = findPullRequestTemplate(cwd)?.content ?? null;
  const checklistSections = repoTemplate ? extractChecklistSections(repoTemplate) : [];
  if (checklistSections.length > 0 && input.checks === undefined) {
    const items = checklistItemTexts(checklistSections);
    return fail(
      "`checks` is required when the repository PR template has checklist sections: pass the items that " +
        "passed by exact text (an empty array when none passed; checklist marks are never guessed). " +
        `Available items: ${items.map((item) => JSON.stringify(item)).join(", ")}`,
    );
  }
  if (input.checks !== undefined) {
    if (checklistSections.length === 0) {
      return fail(
        "the repository PR template has no checklist sections so `checks` must be omitted " +
          "(remove the checks field, or add a checklist section to the repository PR template)",
      );
    }
    try {
      renderChecklistSections(checklistSections, input.checks);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  const warnings: string[] = [];
  let defaultBranch = "";
  let nameWithOwner = "";
  const view = await runner.gh(["repo", "view", "--json", "defaultBranchRef,nameWithOwner"], cwd);
  if (view.code !== 0) {
    if (!input.base) {
      return fail(`gh repo view failed (cannot resolve default branch): ${tail(view.stderr)}`);
    }
    warnings.push(`gh repo view failed; using base override "${input.base}"`);
  } else {
    const rec = asRecord(parseJson(view.stdout)) ?? {};
    const ref = rec.defaultBranchRef;
    if (typeof ref === "string") defaultBranch = ref;
    else {
      const refRec = asRecord(ref);
      if (typeof refRec?.name === "string") defaultBranch = refRec.name;
      else if (typeof rec.defaultBranch === "string") defaultBranch = rec.defaultBranch;
      else {
        const alt = asRecord(rec.defaultBranch);
        if (typeof alt?.name === "string") defaultBranch = alt.name;
      }
    }
    if (typeof rec.nameWithOwner === "string") nameWithOwner = rec.nameWithOwner;
  }
  const base = input.base ?? defaultBranch;
  if (!base) return fail("could not resolve the default branch; pass `base` explicitly");
  if ((strategy === "feature-branch-chain" || strategy === "single-pr") && !nameWithOwner) {
    return fail("could not resolve nameWithOwner via gh repo view; needed to create the PR");
  }

  // Remote: pushDefault, else the sole remote, else an ambiguity error.
  let remote = "";
  const pushDefault = await runner.git(["config", "remote.pushDefault"], cwd);
  if (pushDefault.code === 0 && pushDefault.stdout.trim()) {
    remote = pushDefault.stdout.trim();
  } else {
    const remotesRes = await runner.git(["remote"], cwd);
    if (remotesRes.code !== 0) return fail(`git remote failed: ${tail(remotesRes.stderr)}`);
    const remotes = remotesRes.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (remotes.length === 0) return fail("no git remote configured; cannot publish the chain");
    if (remotes.length > 1) {
      return fail(
        `multiple git remotes (${remotes.join(", ")}); set remote.pushDefault to disambiguate`,
      );
    }
    remote = remotes[0] as string;
  }

  const ancestor = await runner.git(["merge-base", "--is-ancestor", base, branch], cwd);
  if (ancestor.code !== 0) {
    return fail(`base "${base}" is not an ancestor of "${branch}"`);
  }
  const baseShaRes = await runner.git(["rev-parse", `${base}^{commit}`], cwd);
  const baseSha =
    baseShaRes.code === 0 && baseShaRes.stdout.trim() ? baseShaRes.stdout.trim() : base;

  const logRes = await runner.git(
    [
      "log",
      "--first-parent",
      "--reverse",
      "--format=%H%x1f%T%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s%x1f%B%x1e",
      `${base}..${branch}`,
    ],
    cwd,
  );
  if (logRes.code !== 0) {
    return fail(`git log ${base}..${branch} failed: ${tail(logRes.stderr)}`);
  }
  const mergesRes = await runner.git(["rev-list", "--merges", `${base}..${branch}`], cwd);
  const mergeShas = new Set(
    mergesRes.code === 0
      ? mergesRes.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
      : [],
  );
  const metas: CommitRewriteMeta[] = [];
  const rawCommits = logRes.stdout
    .split("\x1e")
    // git puts a newline after each record separator; strip it.
    .map((record) => (record.startsWith("\n") ? record.slice(1) : record))
    .filter((record) => record.trim().length > 0)
    .map((record) => {
      const fields = record.split("\x1f");
      const sha = fields[0]?.trim() ?? "";
      const subject = fields[8] ?? "";
      const message = fields.slice(9).join("\x1f");
      const newline = message.indexOf("\n");
      const body =
        newline >= 0
          ? message.slice(newline + 1).startsWith("\n")
            ? message.slice(newline + 2)
            : message.slice(newline + 1)
          : "";
      metas.push({
        sha,
        tree: fields[1] ?? "",
        authorName: fields[2] ?? "",
        authorEmail: fields[3] ?? "",
        authorDate: fields[4] ?? "",
        committerName: fields[5] ?? "",
        committerEmail: fields[6] ?? "",
        committerDate: fields[7] ?? "",
        message,
      });
      // A merge subject that happens to look conventional still counts as a
      // merge: synthesize two parents so the parser names it.
      return mergeShas.has(sha)
        ? { sha, subject, body, parents: ["merge-parent-1", "merge-parent-2"] }
        : { sha, subject, body };
    });

  if (strategy === "single-pr" && rawCommits.length === 0) {
    return fail(
      `single-pr requires at least one commit since ${base}, but branch "${branch}" has 0 commits`,
    );
  }

  let layers: Layer[];
  try {
    const parsed = parseCommits(rawCommits);
    layers =
      strategy === "single-pr"
        ? parsed.map((commit, index) => ({
            index,
            position: index + 1,
            branch,
            title: commit.subject,
            sourceBranch: branch,
            commit,
            sha: commit.sha,
            type: commit.type,
            scope: commit.scope,
            breaking: commit.breaking,
            description: commit.description,
          }))
        : planLayers(parsed, branch);
  } catch (error) {
    const message =
      error instanceof InvalidCommitsError || error instanceof Error
        ? error.message
        : String(error);
    return fail(message, /single PR/.test(message) ? { recommendation: "single-pr" } : {});
  }
  // Description preflight: every commit in the chain must carry both
  // sections in its body and a Risk trailer, checked after parsing into layers
  // and before any branch creation or push, so a commit that slipped past the
  // bash guard (or was made by a human) fails here with nothing mutated.
  const undescribed = layers
    .map((layer) => ({
      layer,
      missing: [
        ...missingDescriptionSections(layer.commit.body),
        ...(hasRiskTrailer(layer.commit.body) ? [] : ["Risk trailer"]),
      ],
    }))
    .filter((entry) => entry.missing.length > 0);
  if (undescribed.length > 0) {
    const lines = undescribed.map(
      ({ layer, missing }) =>
        `${layer.sha} "${layer.title}": missing ${missing.map((name) => `"${name}"`).join(", ")}`,
    );
    return fail(
      `every commit to publish must have a complete description with both the "What and why" and "How it was tested" sections and a Risk trailer (e.g. "Risk: none" or "Risk: medium"); fix the offending commit(s), then retry:\n${lines.join("\n")}`,
    );
  }

  const trackerBranch = strategy === "feature-branch-chain" ? `${branch}-tracker` : null;
  // single-pr publishes the source branch itself; it may already exist remotely.
  const plannedNames =
    strategy === "single-pr"
      ? []
      : [...layers.map((l) => l.branch), ...(trackerBranch ? [trackerBranch] : [])];
  const existing: string[] = [];
  for (const name of plannedNames) {
    const local = await runner.git(["show-ref", "--verify", "--quiet", `refs/heads/${name}`], cwd);
    if (local.code === 0) existing.push(`${name} (local)`);
    const remoteRef = await runner.git(
      ["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${name}`],
      cwd,
    );
    if (remoteRef.code === 0) existing.push(`${name} (on ${remote})`);
  }
  if (existing.length > 0) {
    return fail(`planned branch(es) already exist: ${existing.join(", ")}`);
  }

  // Risk stripping runs last in preflight, after every validation and
  // before any branch/PR mutation: layers (or the single PR head) publish
  // the rewritten SHAs, while the input commits above were required to
  // carry a valid Risk trailer. The source branch ref itself is untouched.
  try {
    const rewritten = await rewriteCommitsWithoutRisk(runner, cwd, baseSha, metas);
    layers = layers.map((layer, i) => {
      const entry = rewritten[i];
      if (!entry) return layer;
      return {
        ...layer,
        sha: entry.sha,
        commit: { ...layer.commit, sha: entry.sha, body: entry.body },
      };
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }

  return {
    ok: true,
    ctx: {
      base,
      baseSha,
      remote,
      nameWithOwner,
      layers,
      warnings,
      repoTemplate,
      checklistSections,
      checks: input.checks,
      chainBody,
      originalHeadSha: metas[metas.length - 1]?.sha,
    },
  };
}

async function publishSinglePr(
  input: PublishChainInput,
  runner: ChainRunner,
  ctx: PreflightOk,
): Promise<ChainOutcome> {
  const { cwd, branch } = input;
  const {
    base,
    remote,
    nameWithOwner,
    layers,
    warnings,
    repoTemplate,
    checklistSections,
    checks,
    chainBody,
    originalHeadSha,
  } = ctx;
  const partial: Partial<ChainOutcome> = {
    strategy: "single-pr",
    branch,
    base,
    backend: "gh",
    warnings,
  };
  const firstLayer = layers[0] as Layer;
  const headLayer = layers[layers.length - 1] as Layer;
  const singleTitle = layers.length === 1 ? firstLayer.title : deriveTrackerTitle(branch, layers);
  const commitTypes = [...new Set(layers.map((entry) => entry.type))];
  const body = chainBody as [string, string];

  // The Risk-trailer strip rewrites the head commit, so an already-pushed
  // branch cannot fast-forward (B2): push the rewritten head with an
  // explicit lease expecting exactly the pre-rewrite tip we rewrote. The
  // lease refuses if the remote moved to anything else (never blind
  // force). When `ls-remote` reports no remote branch, push with an
  // empty-expect lease (`--force-with-lease=<ref>:`) so a branch created
  // by another publisher between lookup and push is refused instead of
  // being fast-forwarded. An existing remote tip on an unrewritten head
  // keeps the plain (fast-forward) push.
  let pushArgs = ["push", remote, `${headLayer.sha}:refs/heads/${branch}`];
  const tipRes = await runner.git(["ls-remote", remote, `refs/heads/${branch}`], cwd);
  if (tipRes.code !== 0) {
    // A failed remote lookup (network, auth, fetch-URL) proves nothing
    // about the remote tip, so no lease can be formed: refuse before any
    // push or PR creation rather than pushing unleased.
    return failure(
      "publish",
      { ...partial, warnings },
      `failed to look up remote branch "${branch}" on "${remote}" via ls-remote; ` +
        `refusing to push without a lease check: ${tail(tipRes.stderr || tipRes.stdout)}`,
    );
  }
  {
    const tipLine = tipRes.stdout
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.split(/\s+/)[1] === `refs/heads/${branch}`);
    if (tipLine) {
      if (originalHeadSha && headLayer.sha !== originalHeadSha) {
        pushArgs = [
          "push",
          `--force-with-lease=refs/heads/${branch}:${originalHeadSha}`,
          remote,
          `${headLayer.sha}:refs/heads/${branch}`,
        ];
      }
    } else {
      pushArgs = [
        "push",
        `--force-with-lease=refs/heads/${branch}:`,
        remote,
        `${headLayer.sha}:refs/heads/${branch}`,
      ];
    }
  }
  const pushed = await runner.git(pushArgs, cwd);
  if (pushed.code !== 0) {
    return failure(
      "publish",
      { ...partial, warnings },
      `failed to push branch "${branch}": ${tail(pushed.stderr)}`,
    );
  }

  const rendered = renderSinglePrBody({
    body,
    repoTemplate,
    ...(checklistSections.length > 0 ? { checklistSections } : {}),
    ...(checks !== undefined ? { checks } : {}),
    commitTypes,
    issueNumber: input.issue ?? null,
  });
  const tempDir = mkdtempSync(join(tmpdir(), "chained-pr-"));
  let created: RunResult;
  try {
    const file = join(tempDir, "pr-single.md");
    writeFileSync(file, rendered, "utf8");
    created = await runner.gh(
      [
        "pr",
        "create",
        "--repo",
        nameWithOwner,
        "--base",
        base,
        "--head",
        branch,
        "--title",
        singleTitle,
        "--body-file",
        file,
      ],
      cwd,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  if (created!.code !== 0) {
    return failure(
      "publish",
      { ...partial, warnings },
      `failed to create single PR: ${tail(created!.stderr || created!.stdout)}`,
    );
  }
  const number = parsePrNumberFromCreate(created!);
  if (number === null) {
    return failure(
      "publish",
      { ...partial, warnings },
      `could not parse PR number from gh output: ${tail(created!.stdout)}`,
    );
  }

  // Labels via the same best-effort logic as the chain strategies.
  let availableLabels: string[] = [];
  const labelListRes = await runner.gh(["label", "list", "--json", "name", "--limit", "200"], cwd);
  if (labelListRes.code === 0) {
    availableLabels = parseLabelNames(labelListRes.stdout);
  } else {
    warnings.push(`gh label list failed: ${tail(labelListRes.stderr)}`);
  }
  let issueLabels: string[] = [];
  if (input.issue !== undefined) {
    const issueRes = await runner.gh(
      ["issue", "view", String(input.issue), "--json", "labels"],
      cwd,
    );
    if (issueRes.code === 0) issueLabels = parseLabelNames(issueRes.stdout);
    else warnings.push(`gh issue view ${input.issue} failed: ${tail(issueRes.stderr)}`);
  }
  const label = pickLabel({
    availableLabels,
    type: firstLayer.type,
    breaking: layers.some((entry) => entry.breaking),
    issueLabels,
  });
  if (label) {
    await runner.gh(["pr", "edit", String(number), "--add-label", label], cwd);
  }

  return {
    ok: true,
    action: "publish",
    strategy: "single-pr",
    branch,
    base,
    backend: "gh",
    mainPr: { number, branch },
    prs: [{ number, branch, title: singleTitle }],
    warnings,
  };
}

export async function publishChain(input: PublishChainInput): Promise<ChainOutcome> {
  const runner = input.runner ?? defaultChainRunner;
  const { branch, strategy } = input;
  try {
    // S17: a provided workspace is validated (same repository) before any
    // git/gh operation, and then becomes the cwd for preflight and every
    // later operation. Without it, everything runs from the session cwd.
    const cwd =
      input.workspace === undefined
        ? input.cwd
        : await validatePublishWorkspace(runner, input.cwd, input.workspace);
    const effectiveInput: PublishChainInput = cwd === input.cwd ? input : { ...input, cwd };
    const pre = await preflight(effectiveInput, runner);
    if (!pre.ok) return pre.outcome;
    const {
      base,
      baseSha,
      remote,
      nameWithOwner,
      layers,
      warnings,
      repoTemplate,
      checklistSections,
      checks,
      chainBody,
    } = pre.ctx;
    const partial: Partial<ChainOutcome> = { strategy, branch, base, warnings };
    if (strategy === "single-pr") {
      return publishSinglePr(effectiveInput, runner, pre.ctx);
    }
    // Backend: `gh stack` when available; plain `gh` when the probe reported
    // it missing or when `gh stack` refuses with exit 9 (stacks disabled for
    // the repository). An omitted value attempts `gh stack` (direct callers).
    let useStack = input.ghStackAvailable !== false;
    let backend: PublishBackend = useStack ? "gh-stack" : "gh";
    partial.backend = backend;
    const trackerBranch = strategy === "feature-branch-chain" ? `${branch}-tracker` : null;

    // Create each layer branch at its (Risk-stripped) cumulative SHA.
    for (const layer of layers) {
      const created = await runner.git(["branch", layer.branch, layer.sha], cwd);
      if (created.code !== 0) {
        return failure(
          "publish",
          { ...partial, warnings },
          `failed to create layer branch "${layer.branch}": ${tail(created.stderr)}`,
        );
      }
    }

    let trackerPr: { number: number; branch: string } | null = null;
    let trackerTitle = "";
    if (strategy === "feature-branch-chain" && trackerBranch) {
      // GitHub rejects a PR whose head has no commits ahead of its base, so
      // the tracker sits one empty anchor commit ahead of base: same tree,
      // baseSha as parent, no diff. commit-tree touches neither the checked-
      // out branch nor the index/working tree.
      const treeRes = await runner.git(["rev-parse", `${baseSha}^{tree}`], cwd);
      const baseTree = treeRes.code === 0 ? treeRes.stdout.trim() : "";
      if (treeRes.code !== 0 || !baseTree) {
        return failure(
          "publish",
          { ...partial, warnings },
          `failed to create tracker branch "${trackerBranch}": ${tail(treeRes.stderr)}`,
        );
      }
      const anchorRes = await runner.git(
        ["commit-tree", baseTree, "-p", baseSha, "-m", anchorCommitMessage(branch)],
        cwd,
      );
      const anchorSha = anchorRes.code === 0 ? anchorRes.stdout.trim() : "";
      if (anchorRes.code !== 0 || !anchorSha) {
        return failure(
          "publish",
          { ...partial, warnings },
          `failed to create tracker branch "${trackerBranch}": ${tail(anchorRes.stderr)}`,
        );
      }
      const made = await runner.git(["branch", trackerBranch, anchorSha], cwd);
      if (made.code !== 0) {
        return failure(
          "publish",
          { ...partial, warnings },
          `failed to create tracker branch "${trackerBranch}": ${tail(made.stderr)}`,
        );
      }
      const pushed = await runner.git(["push", "-u", remote, trackerBranch], cwd);
      if (pushed.code !== 0) {
        return failure(
          "publish",
          { ...partial, warnings },
          `failed to push tracker branch "${trackerBranch}": ${tail(pushed.stderr)}`,
        );
      }
      trackerTitle = deriveTrackerTitle(branch, layers);
      const placeholder = `Tracker PR for the \`${branch}\` chain. This body will be replaced with the full chain context after the stack is submitted.`;
      const createdPr = await runner.gh(
        [
          "pr",
          "create",
          "--repo",
          nameWithOwner,
          "--base",
          base,
          "--head",
          trackerBranch,
          "--draft",
          "--title",
          trackerTitle,
          "--body",
          placeholder,
        ],
        cwd,
      );
      if (createdPr.code !== 0) {
        return failure(
          "publish",
          { ...partial, warnings },
          `failed to create tracker PR: ${tail(createdPr.stderr || createdPr.stdout)}`,
        );
      }
      const number = parsePrNumberFromCreate(createdPr);
      if (number === null) {
        return failure(
          "publish",
          { ...partial, warnings },
          `could not parse tracker PR number from gh output: ${tail(createdPr.stdout)}`,
        );
      }
      trackerPr = { number, branch: trackerBranch };
    }

    let draftFallback = false;
    const prs: ChainPrSummary[] = [];

    if (useStack) {
      const initBase = trackerBranch ?? base;
      const initRes = await runner.gh(
        ["stack", "init", "--base", initBase, ...layers.map((l) => l.branch)],
        cwd,
      );
      if (initRes.code === 9) {
        // Stacked PRs are disabled for this repository: publish the same
        // chain with plain gh instead of refusing.
        useStack = false;
        backend = "gh";
        partial.backend = backend;
        warnings.push(
          "gh stack is disabled for this repository (exit 9); published the chain with plain gh",
        );
      } else if (initRes.code !== 0) {
        const typed = stackFailure("publish", { ...partial, trackerPr, warnings }, "init", initRes);
        if (typed) return typed;
        return failure(
          "publish",
          { ...partial, trackerPr, warnings },
          `gh stack init failed: ${tail(initRes.stderr || initRes.stdout)}`,
        );
      }
    }

    if (useStack) {
      // Submit open, with a single draft fallback when nothing was created.
      const openRes = await runner.gh(["stack", "submit", "--auto", "--open"], cwd);
      if (openRes.code !== 0) {
        const typed = stackFailure(
          "publish",
          { ...partial, trackerPr, warnings },
          "submit",
          openRes,
        );
        if (typed) return typed;
        const viewRes = await runner.gh(["stack", "view", "--json"], cwd);
        const view = viewRes.code === 0 ? parseStackView(viewRes.stdout) : null;
        const hasLayerPr =
          view?.branches.some((b) => b.prNumber && layers.some((l) => l.branch === b.name)) ??
          false;
        if (openRes.code === 9 && view !== null && !hasLayerPr) {
          // Stacks are disabled for this repository and no layer PR exists:
          // publish the same chain with plain gh.
          useStack = false;
          backend = "gh";
          partial.backend = backend;
          warnings.push(
            "gh stack is disabled for this repository (exit 9); published the chain with plain gh",
          );
        } else if (viewRes.code !== 0 || view === null) {
          return failure(
            "publish",
            { ...partial, trackerPr, warnings },
            `gh stack submit --auto --open failed and stack state could not be verified: ${tail(openRes.stderr || openRes.stdout)}`,
          );
        } else if (hasLayerPr) {
          return failure(
            "publish",
            { ...partial, trackerPr, warnings },
            `gh stack submit --auto --open failed after some PRs were created: ${tail(openRes.stderr || openRes.stdout)}`,
          );
        } else {
          const retryRes = await runner.gh(["stack", "submit", "--auto"], cwd);
          if (retryRes.code !== 0) {
            const retryTyped = stackFailure(
              "publish",
              { ...partial, trackerPr, warnings },
              "submit",
              retryRes,
            );
            if (retryTyped) return retryTyped;
            return failure(
              "publish",
              { ...partial, trackerPr, warnings },
              `gh stack submit --auto --open failed (${tail(openRes.stderr)}) and draft retry failed: ${tail(retryRes.stderr || retryRes.stdout)}`,
            );
          }
          draftFallback = true;
        }
      }

      if (useStack) {
        const finalViewRes = await runner.gh(["stack", "view", "--json"], cwd);
        const finalView = finalViewRes.code === 0 ? parseStackView(finalViewRes.stdout) : null;
        if (!finalView) {
          return failure(
            "publish",
            { ...partial, trackerPr, draftFallback, warnings },
            `gh stack view --json failed after submit: ${tail(finalViewRes.stderr || finalViewRes.stdout)}`,
          );
        }
        const prByBranch = new Map<string, StackViewBranch>();
        for (const b of finalView.branches) prByBranch.set(b.name, b);

        let missing: string | null = null;
        for (const layer of layers) {
          const viewBranch = prByBranch.get(layer.branch);
          if (!viewBranch?.prNumber) {
            missing = layer.branch;
            break;
          }
          const draft = viewBranch.prDraft ?? draftFallback;
          prs.push({
            number: viewBranch.prNumber,
            branch: layer.branch,
            title: layer.title,
            draft,
          });
        }
        if (missing) {
          return failure(
            "publish",
            { ...partial, trackerPr, draftFallback, prs, warnings },
            `missing PR for layer "${missing}" after gh stack submit`,
          );
        }
      }
    }

    if (!useStack) {
      // Plain gh: push every layer branch, then create one PR per layer
      // bottom-up, each based on the previous layer (or the tracker/base for
      // the bottom layer), so every PR shows only its own diff.
      for (const layer of layers) {
        const pushed = await runner.git(["push", "-u", remote, layer.branch], cwd);
        if (pushed.code !== 0) {
          return failure(
            "publish",
            { ...partial, trackerPr, warnings },
            `failed to push layer branch "${layer.branch}": ${tail(pushed.stderr)}`,
          );
        }
      }
      for (let i = 0; i < layers.length; i++) {
        const layer = layers[i] as Layer;
        const layerBase = i === 0 ? (trackerBranch ?? base) : (layers[i - 1] as Layer).branch;
        const placeholder =
          `Layer PR for the \`${layer.branch}\` branch of the \`${branch}\` chain. ` +
          "This body will be replaced with the full layer context.";
        const created = await runner.gh(
          [
            "pr",
            "create",
            "--repo",
            nameWithOwner,
            "--base",
            layerBase,
            "--head",
            layer.branch,
            "--title",
            layer.title,
            "--body",
            placeholder,
          ],
          cwd,
        );
        if (created.code !== 0) {
          return failure(
            "publish",
            { ...partial, trackerPr, prs, warnings },
            `failed to create PR for layer "${layer.branch}": ${tail(created.stderr || created.stdout)}`,
          );
        }
        const number = parsePrNumberFromCreate(created);
        if (number === null) {
          return failure(
            "publish",
            { ...partial, trackerPr, prs, warnings },
            `could not parse PR number for layer "${layer.branch}" from gh output: ${tail(created.stdout)}`,
          );
        }
        prs.push({ number, branch: layer.branch, title: layer.title, draft: false });
      }
    }

    const enriched: LayerBodyLayer[] = layers.map((layer, i) => ({
      ...layer,
      prNumber: (prs[i] as ChainPrSummary).number,
    }));

    const mainPrEntry = prs[prs.length - 1];
    const mainPr =
      trackerPr ??
      (mainPrEntry ? { number: mainPrEntry.number, branch: mainPrEntry.branch } : null);

    // Labels are silent best-effort (never create; failures are ignored, never reported).
    let availableLabels: string[] = [];
    const labelListRes = await runner.gh(
      ["label", "list", "--json", "name", "--limit", "200"],
      cwd,
    );
    if (labelListRes.code === 0) {
      availableLabels = parseLabelNames(labelListRes.stdout);
    } else {
      warnings.push(`gh label list failed: ${tail(labelListRes.stderr)}`);
    }
    let issueLabels: string[] = [];
    if (input.issue !== undefined) {
      const issueRes = await runner.gh(
        ["issue", "view", String(input.issue), "--json", "labels"],
        cwd,
      );
      if (issueRes.code === 0) issueLabels = parseLabelNames(issueRes.stdout);
      else warnings.push(`gh issue view ${input.issue} failed: ${tail(issueRes.stderr)}`);
    }
    const applyLabel = async (
      prNumber: number,
      type: CommitType,
      breaking: boolean,
    ): Promise<void> => {
      const label = pickLabel({ availableLabels, type, breaking, issueLabels });
      if (!label) return;
      await runner.gh(["pr", "edit", String(prNumber), "--add-label", label], cwd);
    };
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i] as Layer;
      const pr = prs[i] as ChainPrSummary;
      await applyLabel(pr.number, layer.type, layer.breaking);
    }
    if (trackerPr) {
      const first = layers[0] as Layer;
      await applyLabel(trackerPr.number, first.type, first.breaking);
    }

    // Second pass: per-layer bodies (and the tracker body). The repo
    // template, its checklist sections and the marked checks come from
    // preflight, so what was validated is what gets rendered.
    for (let i = 0; i < enriched.length; i++) {
      const layer = enriched[i] as LayerBodyLayer;
      const prevSha = i === 0 ? baseSha : (layers[i - 1] as Layer).sha;
      layer.files = await diffStats(runner, cwd, prevSha, layer.sha, warnings);
      layer.startSha = prevSha;
      layer.endSha = layer.sha;
    }
    const tempDir = mkdtempSync(join(tmpdir(), "chained-pr-"));
    try {
      for (let i = 0; i < enriched.length; i++) {
        const layer = enriched[i] as LayerBodyLayer;
        const pr = prs[i] as ChainPrSummary;
        const baseBranch = i === 0 ? (trackerBranch ?? base) : (layers[i - 1] as Layer).branch;
        const isMainLayer = strategy === "stacked-to-main" && i === enriched.length - 1;
        const body = renderLayerBody({
          layers: enriched,
          layer,
          sourceBranch: branch,
          strategy,
          baseBranch,
          chainBaseBranch: base,
          mainPrNumber: trackerPr?.number ?? mainPrEntry?.number ?? null,
          trackerPrNumber: trackerPr?.number ?? null,
          trackerBranch,
          issueNumber: isMainLayer ? (input.issue ?? null) : null,
          repoTemplate,
          ...(checklistSections.length > 0 ? { checklistSections } : {}),
          ...(isMainLayer && checks !== undefined ? { checks } : {}),
        });
        const edited = await writeBody(runner, cwd, pr.number, body, tempDir);
        if (edited.code !== 0) {
          warnings.push(`failed to write body for PR #${pr.number}: ${tail(edited.stderr)}`);
        }
      }
      if (trackerPr) {
        const body = renderTrackerBody({
          layers: enriched,
          sourceBranch: branch,
          strategy,
          trackerBranch: trackerBranch as string,
          trackerPrNumber: trackerPr.number,
          baseBranch: base,
          issueNumber: input.issue ?? null,
          repoTemplate,
          ...(checklistSections.length > 0 ? { checklistSections } : {}),
          ...(checks !== undefined ? { checks } : {}),
          body: chainBody as [string, string],
        });
        const edited = await writeBody(runner, cwd, trackerPr.number, body, tempDir);
        if (edited.code !== 0) {
          warnings.push(
            `failed to write tracker body for PR #${trackerPr.number}: ${tail(edited.stderr)}`,
          );
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    return {
      ok: true,
      action: "publish",
      strategy,
      branch,
      base,
      backend,
      mainPr,
      trackerPr,
      prs: trackerPr
        ? [
            {
              number: trackerPr.number,
              branch: trackerPr.branch,
              title: trackerTitle,
              draft: true,
            },
            ...prs,
          ]
        : prs,
      draftFallback: draftFallback || undefined,
      warnings,
    };
  } catch (error) {
    return failure(
      "publish",
      { strategy, branch },
      error instanceof Error ? error.message : String(error),
    );
  }
}
