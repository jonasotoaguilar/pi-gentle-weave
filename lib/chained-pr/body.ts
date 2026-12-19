/**
 * PR body rendering for the chained-PR core.
 *
 * Pure and Pi-independent except for reading a repository PR template
 * from disk (`findPullRequestTemplate`): no `gh`/`git` execution.
 *
 * A per-layer body is the repository template (when present, kept
 * intact apart from deterministically marking the layer type's
 * checkbox) or the plugin's own fallback template, followed by a
 * generated block: Chain Context table, chain overview diagram with
 * 📍 on this PR, this layer's commits, files table with diff stats,
 * scope includes/excludes, and review notes. Bodies therefore differ
 * automatically per layer. The issue link (`Closes #N`) appears only
 * on the main PR: the last layer for `stacked-to-main`, the tracker
 * PR for `feature-branch-chain`.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CommitType } from "./commits.ts";
import type { Layer } from "./layers.ts";

export type ChainStrategy = "stacked-to-main" | "feature-branch-chain";

/** Per-file diff stats for one layer, supplied by the orchestrator. */
export interface FileStat {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

/** A planned layer plus the PR/file data known at render time. */
export interface LayerBodyLayer extends Layer {
  prNumber?: number | null;
  files?: readonly FileStat[];
  /** Boundary commits of this layer's diff; defaults derive from the chain. */
  startSha?: string;
  endSha?: string;
}

export interface RenderLayerBodyInput {
  layers: readonly LayerBodyLayer[];
  layer: LayerBodyLayer;
  sourceBranch: string;
  strategy: ChainStrategy;
  /** Base branch of this layer's PR; derived from the chain when omitted. */
  baseBranch?: string;
  /** Root branch shown in the diagram (e.g. a `dev` override); defaults per strategy. */
  chainBaseBranch?: string;
  /**
   * Main PR number: the top layer's PR for `stacked-to-main`. For
   * `feature-branch-chain` use `trackerPrNumber` (this field is a
   * fallback alias).
   */
  mainPrNumber?: number | null;
  trackerBranch?: string | null;
  trackerPrNumber?: number | null;
  /** Linked issue; referenced only from the main PR body. */
  issueNumber?: number | null;
  /** Repository template content (see `findPullRequestTemplate`), if any. */
  repoTemplate?: string | null;
  /** Overrides `layer.files` when supplied. */
  files?: readonly FileStat[];
  startSha?: string;
  endSha?: string;
}

export interface RenderTrackerBodyInput {
  layers: readonly LayerBodyLayer[];
  sourceBranch: string;
  strategy?: ChainStrategy;
  trackerBranch?: string;
  trackerPrNumber?: number | null;
  /** Alias for `trackerPrNumber`. */
  mainPrNumber?: number | null;
  /** Branch the tracker stacks on; defaults to `main`. */
  baseBranch?: string;
  issueNumber?: number | null;
  repoTemplate?: string | null;
}

/** Candidate repo PR template paths, in priority order. */
export const PR_TEMPLATE_CANDIDATES = [
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
] as const;

export interface PullRequestTemplate {
  path: string;
  content: string;
}

/** Strip a leading YAML front-matter block (`---` … `---`); unclosed blocks are left intact. */
export function stripYamlFrontMatter(content: string): string {
  // Non-empty block, plus the immediately-closed empty-block case.
  const match =
    /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(content) ??
    /^\uFEFF?---[ \t]*\r?\n---[ \t]*(\r?\n|$)/.exec(content);
  return match ? content.slice(match[0].length) : content;
}

/**
 * Find the repository PR template under `repoRoot`, checking
 * {@link PR_TEMPLATE_CANDIDATES} in order. Directory templates (and
 * directories sitting at a candidate file path) are ignored. Returns
 * the path and front-matter-stripped content, or `null`.
 */
export function findPullRequestTemplate(repoRoot: string): PullRequestTemplate | null {
  for (const relativePath of PR_TEMPLATE_CANDIDATES) {
    const path = join(repoRoot, relativePath);
    let isFile = false;
    try {
      isFile = statSync(path).isFile();
    } catch {
      continue;
    }
    if (!isFile) continue;
    return { path, content: stripYamlFrontMatter(readFileSync(path, "utf8")) };
  }
  return null;
}

/**
 * Mark `- [ ] \`type\``-style checkboxes for `type` as `- [x]` in a
 * repo template. Only an unchecked box whose label starts with the
 * exact type token (optionally wrapped in backticks/bold) is touched;
 * every other line is returned unchanged.
 */
export function markTypeCheckbox(template: string, type: CommitType): string {
  const labelRe = new RegExp(`^(\`{1,3}|\\*\\*)?${type}($|\`{1,3}|\\*\\*)?(?=$|[\\s:.,()\\-—–])`);
  return template
    .split("\n")
    .map((line) => {
      const match = /^(\s*(?:[-*+])\s+)\[\s*\](\s+)(.*)$/.exec(line);
      if (!match?.[3] || !labelRe.test(match[3])) return line;
      return `${match[1]}[x]${match[2]}${match[3]}`;
    })
    .join("\n");
}

function escapeCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\s*\n\s*/g, " ");
}

function prLabel(prNumber: number | null | undefined): string {
  return prNumber == null ? "—" : `#${prNumber}`;
}

function sumFiles(files: readonly FileStat[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { additions, deletions };
}

function filesTable(files: readonly FileStat[]): string {
  const lines = ["| File | Status | Additions | Deletions |", "| --- | --- | ---: | ---: |"];
  for (const file of files) {
    lines.push(
      `| \`${escapeCell(file.path)}\` | ${escapeCell(file.status)} | +${file.additions} | -${file.deletions} |`,
    );
  }
  const totals = sumFiles(files);
  lines.push(`| **Total** | | **+${totals.additions}** | **-${totals.deletions}** |`);
  lines.push(
    "",
    `**Total:** ${files.length} file(s), +${totals.additions}/-${totals.deletions} (${totals.additions + totals.deletions} changed lines)`,
  );
  return lines.join("\n");
}

interface DiagramOptions {
  baseBranch: string;
  markerBranch: string | null;
  trackerBranch?: string | null;
  trackerPrNumber?: number | null;
}

/** Text chain diagram, base first, with 📍 on the marked branch. */
export function renderChainDiagram(
  layers: readonly LayerBodyLayer[],
  options: DiagramOptions,
): string {
  const lines = [`\`\`\`text`, options.baseBranch];
  if (options.trackerBranch) {
    const marker = options.markerBranch === options.trackerBranch ? "📍" : "└─";
    const suffix = marker === "📍" ? "  ← this PR" : "";
    lines.push(`${marker} ${options.trackerBranch} (${prLabel(options.trackerPrNumber)})${suffix}`);
  }
  for (const layer of layers) {
    const marker = options.markerBranch === layer.branch ? "📍" : "└─";
    const suffix = marker === "📍" ? "  ← this PR" : "";
    lines.push(`${marker} ${layer.branch} (${prLabel(layer.prNumber)})${suffix}`);
  }
  lines.push("```");
  return lines.join("\n");
}

function fallbackLayerTemplate(input: {
  layer: LayerBodyLayer;
  total: number;
  sourceBranch: string;
}): string {
  const types: CommitType[] = [
    "feat",
    "fix",
    "docs",
    "chore",
    "refactor",
    "perf",
    "test",
    "ci",
    "build",
    "style",
    "revert",
  ];
  const checkboxes = types
    .map((type) => `- [${type === input.layer.type ? "x" : " "}] \`${type}\``)
    .join("\n");
  return [
    "## Summary",
    "",
    input.layer.description,
    "",
    `This PR is layer ${input.layer.position} of ${input.total} of the \`${input.sourceBranch}\` chain.`,
    "",
    "## Type of change",
    "",
    checkboxes,
    "",
    "## Testing",
    "",
    "- [ ] CI passes",
    "- [ ] Manual verification completed",
  ].join("\n");
}

function fallbackTrackerTemplate(input: { total: number; sourceBranch: string }): string {
  return [
    "## Summary",
    "",
    `Tracker PR for the \`${input.sourceBranch}\` chain (${input.total} layer(s) stacked on this branch).`,
    "",
    "## Testing",
    "",
    "- [ ] CI passes on every layer",
  ].join("\n");
}

/** Render one layer PR body: template (repo or fallback) + generated block. */
export function renderLayerBody(input: RenderLayerBodyInput): string {
  const { layers, sourceBranch, strategy } = input;
  const layerIndex = layers.findIndex(
    (candidate) =>
      candidate === input.layer ||
      (candidate.branch === input.layer.branch && candidate.sha === input.layer.sha),
  );
  if (layerIndex < 0) {
    throw new Error(
      `layer "${input.layer.branch}" (${input.layer.sha}) is not part of the supplied layers`,
    );
  }
  const layer = layers[layerIndex] as LayerBodyLayer;
  const total = layers.length;
  const previous = layerIndex > 0 ? layers[layerIndex - 1] : undefined;
  const next = layerIndex < total - 1 ? layers[layerIndex + 1] : undefined;
  const isFeatureChain = strategy === "feature-branch-chain";
  const trackerBranch = input.trackerBranch ?? (isFeatureChain ? `${sourceBranch}-tracker` : null);
  const baseBranch =
    input.baseBranch ?? previous?.branch ?? (isFeatureChain ? (trackerBranch as string) : "main");
  const isMainLayer = !isFeatureChain && layerIndex === total - 1;
  const mainPrNumber = isFeatureChain
    ? (input.trackerPrNumber ?? input.mainPrNumber ?? null)
    : (input.mainPrNumber ?? layers[total - 1]?.prNumber ?? null);
  const files = input.files ?? layer.files ?? [];
  const totals = sumFiles(files);
  const changedLines = totals.additions + totals.deletions;
  const startsAt = input.startSha ?? layer.startSha ?? previous?.commit.sha ?? layer.commit.sha;
  const endsWith = input.endSha ?? layer.endSha ?? layer.commit.sha;
  const otherBranches = layers
    .filter((_, index) => index !== layerIndex)
    .map((other) => `\`${other.branch}\``)
    .join(", ");

  const generated = [
    "## Chain Context",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Chain | \`${sourceBranch}\` |`,
    `| Main PR | ${prLabel(mainPrNumber)} |`,
    `| Position | ${layer.position} of ${total} |`,
    `| Base | \`${baseBranch}\` |`,
    `| Depends on | ${previous ? `\`${previous.branch}\`` : "—"} |`,
    `| Follow-up | ${next ? `\`${next.branch}\`` : "—"} |`,
    `| Review budget | ${changedLines} changed lines / 400 |`,
    `| Starts at | \`${startsAt}\` |`,
    `| Ends with | \`${endsWith}\` |`,
    "",
    "## Chain Overview",
    "",
    renderChainDiagram(layers, {
      baseBranch:
        input.chainBaseBranch ??
        (isFeatureChain
          ? baseBranch === trackerBranch
            ? "main"
            : baseBranch
          : layerIndex === 0
            ? baseBranch
            : "main"),
      markerBranch: layer.branch,
      trackerBranch: isFeatureChain ? trackerBranch : null,
      trackerPrNumber: mainPrNumber,
    }),
    "",
    "## This layer",
    "",
    "Commits:",
    "",
    `- \`${layer.commit.sha}\` ${escapeCell(layer.commit.subject)}`,
    "",
    "Files changed:",
    "",
    filesTable(files),
    "",
    "## Scope",
    "",
    `**Includes:** \`${escapeCell(layer.title)}\` — the commit listed above.`,
    `**Excludes:** every other layer commit${otherBranches ? ` (${otherBranches})` : ""}; those changes belong to their own PRs in this chain.`,
    "",
    "## Review notes",
    "",
    `This PR diff is this layer only: review just the files above against \`${baseBranch}\`${previous ? ` (which depends on \`${previous.branch}\`)` : ""}. Do not review commits from other layers here; they are stacked above or below this PR. The 400-line review budget is informational for this layer (${changedLines} changed lines).`,
  ];
  if (isMainLayer && input.issueNumber != null) {
    generated.push("", `Closes #${input.issueNumber}`);
  }

  const block = `<!-- chained-pr:generated -->\n${generated.join("\n")}`;
  const repoTemplate = input.repoTemplate?.trim().length ? input.repoTemplate : null;
  const head = repoTemplate
    ? markTypeCheckbox(repoTemplate.trimEnd(), layer.type)
    : fallbackLayerTemplate({ layer, total, sourceBranch });
  return `${head}\n\n---\n\n${block}\n`;
}

/** Render the feature-branch-chain tracker PR body. */
export function renderTrackerBody(input: RenderTrackerBodyInput): string {
  const { layers, sourceBranch } = input;
  const trackerBranch = input.trackerBranch ?? `${sourceBranch}-tracker`;
  const baseBranch = input.baseBranch ?? "main";
  const trackerPrNumber = input.trackerPrNumber ?? input.mainPrNumber ?? null;

  const layerRows = layers.map((layer) => {
    const totals = sumFiles(layer.files ?? []);
    return `| ${layer.position} | \`${layer.branch}\` | ${prLabel(layer.prNumber)} | ${escapeCell(layer.title)} | +${totals.additions} | -${totals.deletions} |`;
  });
  const allFiles = layers.flatMap((layer) => layer.files ?? []);
  const grand = sumFiles(allFiles);

  const generated = [
    "## Chain Context",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Chain | \`${sourceBranch}\` |`,
    `| Main PR | ${prLabel(trackerPrNumber)} (this tracker PR) |`,
    `| Tracker branch | \`${trackerBranch}\` |`,
    `| Base | \`${baseBranch}\` |`,
    `| Layers | ${layers.length} |`,
    `| Review budget | ${grand.additions + grand.deletions} changed lines / 400 (all layers; informational) |`,
    "",
    "## Chain Overview",
    "",
    renderChainDiagram(layers, {
      baseBranch,
      markerBranch: trackerBranch,
      trackerBranch,
      trackerPrNumber,
    }),
    "",
    "## Layers",
    "",
    "| Position | Branch | PR | Title | Additions | Deletions |",
    "| ---: | --- | --- | --- | ---: | ---: |",
    ...layerRows,
    "",
    `**Total:** ${layers.length} layer(s), +${grand.additions}/-${grand.deletions} (${grand.additions + grand.deletions} changed lines)`,
  ];
  if (input.issueNumber != null) {
    generated.push("", `Closes #${input.issueNumber}`);
  }

  const block = `<!-- chained-pr:generated -->\n${generated.join("\n")}`;
  const repoTemplate = input.repoTemplate?.trim().length ? input.repoTemplate : null;
  const head = repoTemplate
    ? repoTemplate.trimEnd()
    : fallbackTrackerTemplate({ total: layers.length, sourceBranch });
  return `${head}\n\n---\n\n${block}\n`;
}
