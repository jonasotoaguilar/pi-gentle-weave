/**
 * Chained-PR orchestration: publish and refresh.
 *
 * `publishChain` turns one source branch's conventional commits into one
 * layer branch per commit (created at cumulative SHAs, no checkout/rebase/
 * cherry-pick, history never rewritten), stacks them with `gh stack`, then
 * applies labels and writes per-layer PR bodies in a second pass.
 * `refreshChain` re-renders every body of an existing stack after
 * amend/rebase fixups. Both return structured outcomes and never throw for
 * expected repository/`gh` failures (exit 9 = stacked PRs disabled -> report
 * and recommend a single PR, never a hand-built chain; exit 3 = conflict).
 * Processes run only through the injectable {@link ChainRunner}.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChainStrategy,
  type CheckInput,
  type ChecklistSection,
  extractChecklistSections,
  type FileStat,
  findPullRequestTemplate,
  type LayerBodyLayer,
  markedChecksFromBody,
  normalizeChainBody,
  renderChecklistSections,
  renderLayerBody,
  renderTrackerBody,
} from "./body.ts";
import { COMMIT_TYPES, type CommitType, InvalidCommitsError, parseCommits } from "./commits.ts";
import {
  hasRiskTrailer,
  missingDescriptionSections,
  parseDescriptionSections,
} from "./description.ts";
import { pickLabel } from "./labels.ts";
import { type Layer, planLayers } from "./layers.ts";
import { type ChainRunner, defaultChainRunner, type RunResult } from "./runner.ts";

export interface PublishChainInput {
  cwd: string;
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
   * Optional whole-chain body: exactly two non-empty sections
   * `[whatAndWhy, tested]`. Used only by `feature-branch-chain`
   * (tracker sections, recorded in the anchor commit); ignored for
   * `stacked-to-main`.
   */
  body?: readonly [string, string];
  runner?: ChainRunner;
}

export interface RefreshChainInput {
  cwd: string;
  /** Branch that must belong to the active stack (no checkout is performed). */
  branch?: string;
  runner?: ChainRunner;
}

export interface ChainPrSummary {
  number: number;
  branch: string;
  title: string;
  draft?: boolean | undefined;
}

export interface ChainOutcome {
  ok: boolean;
  action: "publish" | "refresh";
  strategy?: ChainStrategy;
  branch?: string;
  base?: string;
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

/** Handle typed `gh stack` exits: 9 -> single-PR recommendation, 3 -> conflict. */
function stackFailure(
  action: ChainOutcome["action"],
  partial: Partial<ChainOutcome>,
  phase: string,
  result: RunResult,
): ChainOutcome | null {
  const detail = tail(result.stderr || result.stdout);
  if (result.code === 9) {
    return failure(
      action,
      { ...partial, code: 9, recommendation: "single-pr" },
      `gh stack ${phase} failed: stacked PRs are disabled for this repository (exit 9). ` +
        `Use a single PR instead; no hand-built chain was created.${detail ? ` ${detail}` : ""}`,
    );
  }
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

const CHAIN_BODY_START = "<!-- chained-pr:chain-body -->";
const CHAIN_BODY_END = "<!-- /chained-pr:chain-body -->";

/**
 * Tracker anchor commit message. With a chain body, the two sections
 * are recorded between markers in the message body so refresh can
 * re-read them from the tracker branch tip (S4).
 */
function anchorCommitMessage(branch: string, chainBody?: readonly [string, string]): string {
  const subject = `chore: start ${branch} chain tracker`;
  if (!chainBody) return subject;
  return [
    subject,
    "",
    CHAIN_BODY_START,
    "What and why:",
    chainBody[0],
    "",
    "How it was tested:",
    chainBody[1],
    CHAIN_BODY_END,
  ].join("\n");
}

/** Read a recorded chain body back out of an anchor commit message. */
function chainBodyFromAnchorMessage(message: string): [string, string] | undefined {
  const start = message.indexOf(CHAIN_BODY_START);
  if (start < 0) return undefined;
  const innerStart = start + CHAIN_BODY_START.length;
  const end = message.indexOf(CHAIN_BODY_END, innerStart);
  if (end < 0) return undefined;
  const parsed = parseDescriptionSections(message.slice(innerStart, end));
  return parsed.whatAndWhy && parsed.howItWasTested
    ? [parsed.whatAndWhy, parsed.howItWasTested]
    : undefined;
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

  // Checklist validation happens in preflight, before any branch creation or
  // push: the repo template is read fresh at build time, and unknown items
  // fail listing the available ones.
  const repoTemplate = findPullRequestTemplate(cwd)?.content ?? null;
  const checklistSections = repoTemplate ? extractChecklistSections(repoTemplate) : [];
  if (checklistSections.length > 0 && input.checks === undefined) {
    return fail(
      "`checks` is required (mandatory) when the repository PR template has checklist sections " +
        `(${checklistSections.map((s) => s.title).join(", ")}); pass checks for the items that passed ` +
        "(an empty array when none passed); checklist marks are never guessed",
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
  if (strategy === "feature-branch-chain" && !nameWithOwner) {
    return fail("could not resolve nameWithOwner via gh repo view; needed for the tracker PR");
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
    ["log", "--first-parent", "--reverse", "--format=%H%x1f%s%x1f%b%x1e", `${base}..${branch}`],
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
  const rawCommits = logRes.stdout
    .split("\x1e")
    // git puts a newline after each record separator; strip it.
    .map((record) => (record.startsWith("\n") ? record.slice(1) : record))
    .filter((record) => record.trim().length > 0)
    .map((record) => {
      const firstSep = record.indexOf("\x1f");
      const secondSep = firstSep >= 0 ? record.indexOf("\x1f", firstSep + 1) : -1;
      const sha = firstSep >= 0 ? record.slice(0, firstSep) : record.trim();
      const subject =
        firstSep >= 0
          ? secondSep >= 0
            ? record.slice(firstSep + 1, secondSep)
            : record.slice(firstSep + 1)
          : "";
      const body = secondSep >= 0 ? record.slice(secondSep + 1) : "";
      // A merge subject that happens to look conventional still counts as a
      // merge: synthesize two parents so the parser names it.
      return mergeShas.has(sha)
        ? { sha, subject, body, parents: ["merge-parent-1", "merge-parent-2"] }
        : { sha, subject, body };
    });

  let layers: Layer[];
  try {
    const parsed = parseCommits(rawCommits);
    layers = planLayers(parsed, branch);
  } catch (error) {
    const message =
      error instanceof InvalidCommitsError || error instanceof Error
        ? error.message
        : String(error);
    return fail(message, /single PR/.test(message) ? { recommendation: "single-pr" } : {});
  }
  // Description preflight (S7): every commit in the chain must carry both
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
      `every commit in the chain must have a complete description with both the "What and why" and "How it was tested" sections and a Risk trailer (e.g. "Risk: none" or "Risk: medium"); amend the offending commit(s), then retry:\n${lines.join("\n")}`,
    );
  }

  const trackerBranch = strategy === "feature-branch-chain" ? `${branch}-tracker` : null;
  const plannedNames = [...layers.map((l) => l.branch), ...(trackerBranch ? [trackerBranch] : [])];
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
    },
  };
}

export async function publishChain(input: PublishChainInput): Promise<ChainOutcome> {
  const runner = input.runner ?? defaultChainRunner;
  const { cwd, branch, strategy } = input;
  try {
    const pre = await preflight(input, runner);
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
    const trackerBranch = strategy === "feature-branch-chain" ? `${branch}-tracker` : null;

    // Create each layer branch at its cumulative SHA (no checkout/rewrite).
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
        ["commit-tree", baseTree, "-p", baseSha, "-m", anchorCommitMessage(branch, chainBody)],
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

    const initBase = trackerBranch ?? base;
    const initRes = await runner.gh(
      ["stack", "init", "--base", initBase, ...layers.map((l) => l.branch)],
      cwd,
    );
    if (initRes.code !== 0) {
      const typed = stackFailure("publish", { ...partial, trackerPr, warnings }, "init", initRes);
      if (typed) return typed;
      return failure(
        "publish",
        { ...partial, trackerPr, warnings },
        `gh stack init failed: ${tail(initRes.stderr || initRes.stdout)}`,
      );
    }

    // Submit open, with a single draft fallback when nothing was created.
    let draftFallback = false;
    const openRes = await runner.gh(["stack", "submit", "--auto", "--open"], cwd);
    if (openRes.code !== 0) {
      const typed = stackFailure("publish", { ...partial, trackerPr, warnings }, "submit", openRes);
      if (typed) return typed;
      const viewRes = await runner.gh(["stack", "view", "--json"], cwd);
      const view = viewRes.code === 0 ? parseStackView(viewRes.stdout) : null;
      const hasLayerPr =
        view?.branches.some((b) => b.prNumber && layers.some((l) => l.branch === b.name)) ?? false;
      if (viewRes.code !== 0 || view === null) {
        return failure(
          "publish",
          { ...partial, trackerPr, warnings },
          `gh stack submit --auto --open failed and stack state could not be verified: ${tail(openRes.stderr || openRes.stdout)}`,
        );
      }
      if (hasLayerPr) {
        return failure(
          "publish",
          { ...partial, trackerPr, warnings },
          `gh stack submit --auto --open failed after some PRs were created: ${tail(openRes.stderr || openRes.stdout)}`,
        );
      }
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

    const prs: ChainPrSummary[] = [];
    const enriched: LayerBodyLayer[] = [];
    let missing: string | null = null;
    for (const layer of layers) {
      const viewBranch = prByBranch.get(layer.branch);
      if (!viewBranch?.prNumber) {
        missing = layer.branch;
        break;
      }
      const draft = viewBranch.prDraft ?? draftFallback;
      prs.push({ number: viewBranch.prNumber, branch: layer.branch, title: layer.title, draft });
      enriched.push({ ...layer, prNumber: viewBranch.prNumber });
    }
    if (missing) {
      return failure(
        "publish",
        { ...partial, trackerPr, draftFallback, prs, warnings },
        `missing PR for layer "${missing}" after gh stack submit`,
      );
    }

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
          ...(chainBody ? { body: chainBody } : {}),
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

// ---------------------------------------------------------------------------
// refresh
// ---------------------------------------------------------------------------

function detectIssueNumber(body: string): number | null {
  const match = /\b(?:Closes|Fixes|Resolves|Refs)\s+#(\d+)/i.exec(body);
  return match?.[1] ? Number(match[1]) : null;
}

function detectChainSource(body: string): string | null {
  const match = /\| Chain \| `([^`]+)` \|/.exec(body);
  return match?.[1] ?? null;
}

function detectBaseBranch(body: string): string | null {
  const match = /\| Base \| `([^`]+)` \|/.exec(body);
  return match?.[1] ?? null;
}

/**
 * Refresh the chain's PR bodies from the stack that contains the cwd's current branch.
 * Callers needing another branch use {@link refreshChain}, which switches temporarily and restores.
 */
async function refreshChainOnCurrentBranch(
  input: RefreshChainInput,
  runner: ChainRunner,
): Promise<ChainOutcome> {
  const { cwd } = input;
  try {
    const viewRes = await runner.gh(["stack", "view", "--json"], cwd);
    if (viewRes.code !== 0) {
      if (viewRes.code === 9 || viewRes.code === 3) {
        const typed = stackFailure("refresh", {}, "view", viewRes);
        if (typed) return typed;
      }
      return failure(
        "refresh",
        {},
        `gh stack view --json failed: ${tail(viewRes.stderr || viewRes.stdout)}`,
      );
    }
    const view = parseStackView(viewRes.stdout);
    if (!view || view.branches.length === 0) {
      return failure("refresh", {}, "no active stack found via gh stack view --json");
    }
    const trunk = view.trunk;
    const inStack = (name: string) => name === trunk || view.branches.some((b) => b.name === name);
    if (input.branch && !inStack(input.branch)) {
      return failure(
        "refresh",
        {},
        `branch "${input.branch}" is not part of the active stack; run refresh from that branch (checkout "${input.branch}" first)`,
      );
    }

    const isFeatureChain = trunk.endsWith("-tracker");
    const warnings: string[] = [];

    // Rebuild layers from branch heads/subjects, including each head
    // commit's body so What and why / How it was tested re-render.
    const rawCommits: { sha: string; subject: string; body: string }[] = [];
    for (const vb of view.branches) {
      let head = vb.head ?? "";
      if (!head) {
        const rev = await runner.git(["rev-parse", vb.name], cwd);
        head = rev.code === 0 ? rev.stdout.trim() : vb.name;
      }
      const logRes = await runner.git(["log", "-1", "--format=%s%x1f%b", head], cwd);
      const raw = logRes.code === 0 ? logRes.stdout : "";
      const sep = raw.indexOf("\x1f");
      const subject = (sep >= 0 ? raw.slice(0, sep) : raw).trim();
      const body = sep >= 0 ? raw.slice(sep + 1) : "";
      rawCommits.push({ sha: head, subject, body });
    }
    let baseLayers: Layer[];
    try {
      const parsed = parseCommits(rawCommits);
      // sourceBranch is refined below from the main PR body when present.
      baseLayers = planLayers(parsed, input.branch ?? view.currentBranch ?? trunk);
    } catch (error) {
      return failure("refresh", {}, error instanceof Error ? error.message : String(error));
    }
    const layers: Layer[] = baseLayers.map((layer, i) => ({
      ...layer,
      branch: (view.branches[i] as StackViewBranch).name,
    }));

    const topPrNumber = (view.branches[view.branches.length - 1] as StackViewBranch).prNumber;
    let trackerPr: { number: number; branch: string } | null = null;
    let mainPrBody = "";
    let mainPrForIssue: { number: number; branch: string } | null = topPrNumber
      ? {
          number: topPrNumber,
          branch: (view.branches[view.branches.length - 1] as StackViewBranch).name,
        }
      : null;

    if (isFeatureChain) {
      const trackerView = await runner.gh(["pr", "view", trunk, "--json", "number,body"], cwd);
      if (trackerView.code === 0) {
        const rec = asRecord(parseJson(trackerView.stdout));
        if (typeof rec?.number === "number") {
          trackerPr = { number: rec.number, branch: trunk };
          mainPrForIssue = trackerPr;
          mainPrBody = typeof rec.body === "string" ? rec.body : "";
        }
      } else {
        warnings.push(`gh pr view ${trunk} failed: ${tail(trackerView.stderr)}`);
      }
    }
    if (!isFeatureChain && mainPrForIssue) {
      const mainView = await runner.gh(
        ["pr", "view", String(mainPrForIssue.number), "--json", "number,body"],
        cwd,
      );
      if (mainView.code === 0) {
        const rec = asRecord(parseJson(mainView.stdout));
        mainPrBody = typeof rec?.body === "string" ? rec.body : "";
      } else {
        warnings.push(`gh pr view ${mainPrForIssue.number} failed: ${tail(mainView.stderr)}`);
      }
    }

    const issueNumber = detectIssueNumber(mainPrBody);
    const sourceBranch =
      detectChainSource(mainPrBody) ??
      (isFeatureChain
        ? trunk.slice(0, -"-tracker".length)
        : (input.branch ?? layers[layers.length - 1]?.branch ?? trunk));
    // Feature chains: the stack trunk is the tracker, whose own base (the
    // original default branch) is not in view JSON; recover it from the
    // existing tracker body when available.
    const detectedBase = detectBaseBranch(mainPrBody);
    const chainBaseBranch = isFeatureChain ? (detectedBase ?? undefined) : trunk;

    // A chain body recorded in the tracker anchor commit (S4) is
    // re-read from the tracker branch tip; without one the tracker
    // refreshes to the compact fallback.
    let recordedChainBody: [string, string] | undefined;
    if (isFeatureChain) {
      const anchorRes = await runner.git(["log", "-1", "--format=%B", trunk], cwd);
      if (anchorRes.code === 0) recordedChainBody = chainBodyFromAnchorMessage(anchorRes.stdout);
    }

    const trunkShaRes = await runner.git(["rev-parse", trunk], cwd);
    const trunkSha =
      trunkShaRes.code === 0 && trunkShaRes.stdout.trim()
        ? trunkShaRes.stdout.trim()
        : (view.branches[0]?.base ?? "");

    const enriched: LayerBodyLayer[] = layers.map((layer, i) => ({
      ...layer,
      prNumber: view.branches[i]?.prNumber ?? null,
      startSha: i === 0 ? trunkSha : (layers[i - 1]?.sha ?? trunkSha),
      endSha: layer.sha,
    }));
    for (let i = 0; i < enriched.length; i++) {
      const layer = enriched[i] as LayerBodyLayer;
      const prevSha = i === 0 ? trunkSha : (layers[i - 1] as Layer).sha;
      layer.files = prevSha ? await diffStats(runner, cwd, prevSha, layer.sha, warnings) : [];
    }

    const repoTemplate = findPullRequestTemplate(cwd)?.content ?? null;
    const checklistSections = repoTemplate ? extractChecklistSections(repoTemplate) : [];
    // Refresh takes no `checks` input: recover the marked items (and notes)
    // from the already-fetched main PR body, falling back to [] when the
    // repo template has no checklist sections or nothing was marked.
    const existingChecks =
      checklistSections.length > 0 ? markedChecksFromBody(checklistSections, mainPrBody) : [];
    const strategy: ChainStrategy = isFeatureChain ? "feature-branch-chain" : "stacked-to-main";
    const prs: ChainPrSummary[] = [];
    const tempDir = mkdtempSync(join(tmpdir(), "chained-pr-"));
    try {
      for (let i = 0; i < enriched.length; i++) {
        const layer = enriched[i] as LayerBodyLayer;
        const viewBranch = view.branches[i] as StackViewBranch;
        if (!viewBranch.prNumber) {
          warnings.push(`no PR for layer "${layer.branch}"; skipped body refresh`);
          continue;
        }
        const baseBranch = i === 0 ? trunk : (layers[i - 1] as Layer).branch;
        const prEntry: ChainPrSummary = {
          number: viewBranch.prNumber,
          branch: layer.branch,
          title: layer.title,
          draft: viewBranch.prDraft,
        };
        prs.push(prEntry);
        const isMainLayer = !isFeatureChain && i === enriched.length - 1;
        const body = renderLayerBody({
          layers: enriched,
          layer,
          sourceBranch,
          strategy,
          baseBranch,
          ...(chainBaseBranch ? { chainBaseBranch } : {}),
          mainPrNumber: trackerPr?.number ?? topPrNumber ?? null,
          trackerPrNumber: trackerPr?.number ?? null,
          trackerBranch: isFeatureChain ? trunk : null,
          issueNumber: isMainLayer ? issueNumber : null,
          repoTemplate,
          ...(checklistSections.length > 0 ? { checklistSections } : {}),
          ...(isMainLayer ? { checks: existingChecks } : {}),
        });
        const edited = await writeBody(runner, cwd, viewBranch.prNumber, body, tempDir);
        if (edited.code !== 0) {
          warnings.push(
            `failed to write body for PR #${viewBranch.prNumber}: ${tail(edited.stderr)}`,
          );
        }
      }
      if (isFeatureChain && trackerPr) {
        const body = renderTrackerBody({
          layers: enriched,
          sourceBranch,
          strategy,
          trackerBranch: trunk,
          trackerPrNumber: trackerPr.number,
          ...(chainBaseBranch ? { baseBranch: chainBaseBranch } : {}),
          issueNumber,
          repoTemplate,
          ...(checklistSections.length > 0 ? { checklistSections } : {}),
          checks: existingChecks,
          ...(recordedChainBody ? { body: recordedChainBody } : {}),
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

    const mainPr = trackerPr ?? mainPrForIssue;
    const allPrs = trackerPr
      ? [
          {
            number: trackerPr.number,
            branch: trackerPr.branch,
            title: trackerPr.branch,
            draft: true,
          },
          ...prs,
        ]
      : prs;
    return {
      ok: true,
      action: "refresh",
      strategy,
      branch: sourceBranch,
      base: trunk,
      mainPr,
      trackerPr,
      prs: allPrs,
      warnings,
    };
  } catch (error) {
    return failure("refresh", {}, error instanceof Error ? error.message : String(error));
  }
}

/**
 * Refresh the PR bodies of an existing chain. With `branch` the worktree switches to that branch
 * for the duration (requires a clean tree) and restores the original branch afterwards.
 */
export async function refreshChain(input: RefreshChainInput): Promise<ChainOutcome> {
  const runner = input.runner ?? defaultChainRunner;
  const { cwd } = input;
  const currentRes = await runner.git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  const current = currentRes.code === 0 ? currentRes.stdout.trim() : "";
  let switched = false;
  if (input.branch !== undefined && current !== "" && current !== input.branch) {
    const existsRes = await runner.git(
      ["show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`],
      cwd,
    );
    if (existsRes.code !== 0) {
      return failure(
        "refresh",
        {},
        `branch "${input.branch}" is not part of the active stack; run refresh from that branch (checkout "${input.branch}" first)`,
      );
    }
    if (current === "HEAD") {
      return failure(
        "refresh",
        {},
        `cannot refresh branch "${input.branch}" from a detached HEAD; checkout a stack branch first`,
      );
    }
    const statusRes = await runner.git(["status", "--porcelain"], cwd);
    if (statusRes.code === 0 && statusRes.stdout.trim().length > 0) {
      return failure(
        "refresh",
        {},
        `cannot switch to branch "${input.branch}" for refresh: working tree is dirty; commit or stash first`,
      );
    }
    const switchRes = await runner.git(["switch", input.branch], cwd);
    if (switchRes.code !== 0) {
      return failure(
        "refresh",
        {},
        `cannot switch to branch "${input.branch}": ${tail(switchRes.stderr || switchRes.stdout)}`,
      );
    }
    switched = true;
  }
  try {
    return await refreshChainOnCurrentBranch(input, runner);
  } finally {
    if (switched) await runner.git(["switch", current], cwd);
  }
}
