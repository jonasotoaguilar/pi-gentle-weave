/**
 * PR body rendering for the chained-PR core.
 *
 * Pure and Pi-independent except for reading a repository PR template
 * from disk (`findPullRequestTemplate`): no `gh`/`git` execution.
 *
 * A body is composed from the generic base sections, then a generated
 * block, then the checklist sections at the very end. The base
 * sections are: `## Linked Issue` (`Closes #N`; main PR only, when an
 * issue was supplied), `## What and why` and `## How it was tested`
 * (from that layer commit's description body). The generated block
 * (`<!-- chained-pr:generated -->`) carries Chain Context (with a
 * `Tracker PR` row instead of `Main PR` for `feature-branch-chain`;
 * `Depends on` / `Follow-up` show `#<PR>` tags) and a nested Chain
 * Overview tree with 📍 on this PR. The checklist sections (main PR
 * only) come last: the repo template's checklist-bearing sections,
 * marked from the `checks` input with the `Type` box auto-marked from
 * the layer commit type, or the generic base Checklist when the repo
 * template has none. The main PR is the last layer for
 * `stacked-to-main` and the tracker PR for `feature-branch-chain`.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { COMMIT_TYPES, type CommitType } from "./commits.ts";
import { parseDescriptionSections } from "./description.ts";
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

/** One checklist answer: the item text to mark, with an optional note. */
export interface CheckInput {
  item: string;
  note?: string;
}

/**
 * A markdown section extracted from a repo PR template because its
 * body holds task-list items. `body` is the section content after the
 * heading line (leading/trailing blank lines trimmed).
 */
export interface ChecklistSection {
  title: string;
  level: number;
  body: string;
}

const NOT_PROVIDED = "_Not provided in the commit description._";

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
  /** Pre-extracted repo checklist sections; overrides extraction from `repoTemplate`. */
  checklistSections?: readonly ChecklistSection[];
  /** Checklist items to mark; rendered only on the main PR. */
  checks?: readonly CheckInput[];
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
  /** Pre-extracted repo checklist sections; overrides extraction from `repoTemplate`. */
  checklistSections?: readonly ChecklistSection[];
  /** Checklist items to mark on the tracker (the main PR). */
  checks?: readonly CheckInput[];
  /**
   * Optional whole-chain body: exactly two non-empty sections
   * `[whatAndWhy, tested]` for the tracker. Without it the tracker
   * falls back to a compact one-line-per-layer list.
   */
  body?: readonly [string, string];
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
 * Whether a checkbox label starts with `type` as its exact leading
 * token: a single backticked, bold or plain token (`feat`, **feat**),
 * or one of the slash-grouped backticked tokens at the start of the
 * label (`` `refactor` / `test` / `chore` ``). Words elsewhere in the
 * label never count.
 */
function labelStartsWithType(label: string, type: CommitType): boolean {
  let rest = label.trimStart();
  let first = true;
  while (rest.length > 0) {
    const backticked = /^`{1,3}([^`]+?)`{1,3}/.exec(rest);
    const bold = backticked ? null : /^\*\*([^*]+)\*\*/.exec(rest);
    const plain = backticked || bold ? null : /^([A-Za-z]+)/.exec(rest);
    const picked = backticked ?? bold ?? plain;
    if (!picked?.[1]) return false;
    const kind = backticked ? "backticked" : bold ? "bold" : "plain";
    const token = picked[1].trim().replace(/[:\s]+$/, "");
    rest = rest.slice(picked[0].length);
    const next = rest[0];
    if (next !== undefined && !/[\s:.,()\-—–/]/.test(next)) return false;
    if (token === type && (first || kind === "backticked")) return true;
    if (kind !== "backticked") return false;
    const slash = /^\s*\/\s*/.exec(rest);
    if (!slash) return false;
    rest = rest.slice(slash[0].length);
    first = false;
  }
  return false;
}

/** Whether a label's leading token is any commit type (see {@link labelStartsWithType}). */
function labelStartsWithAnyCommitType(label: string): boolean {
  return COMMIT_TYPES.some((type) => labelStartsWithType(label, type));
}

/**
 * Mark `- [ ] \`type\``-style checkboxes for `type` as `- [x]`, but
 * only inside the repo template's `Type` section (the section whose
 * heading is `Type`). Items in any other section (e.g. `Test plan`)
 * are never touched, even when their label starts with the type.
 * Within that section only a label whose exact leading token(s)
 * name the type (see {@link labelStartsWithType}) is marked; every
 * other line is returned unchanged.
 */
export function markTypeCheckbox(template: string, type: CommitType): string {
  let inTypeSection = false;
  let fence: Fence | null = null;
  return template
    .split("\n")
    .map((line) => {
      const before = fence;
      if (fence) {
        if (isFenceCloser(line, fence)) fence = null;
      } else {
        fence = fenceOpener(line);
      }
      if (before === null) {
        const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*$/.exec(line);
        if (heading?.[1]) {
          const title = heading[1]
            .replace(/\s+#+\s*$/, "")
            .trim()
            .replace(/[:\s]+$/, "")
            .toLowerCase();
          inTypeSection = title === "type";
          return line;
        }
      }
      if (!inTypeSection) return line;
      const match = /^(\s*(?:[-*+])\s+)\[\s*\](\s+)(.*)$/.exec(line);
      if (!match?.[3] || !labelStartsWithType(match[3], type)) return line;
      return `${match[1]}[x]${match[2]}${match[3]}`;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Checklist sections
// ---------------------------------------------------------------------------

const TASK_ITEM_RE = /^(\s*[-*+]\s+)\[([ xX])\](\s+)(.*)$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*$/;
const SKIPPED_SECTION_TITLES = new Set(["linked issue", "what and why", "how it was tested"]);

interface Fence {
  char: string;
  length: number;
}

function fenceOpener(line: string): Fence | null {
  const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
  if (!match?.[1]) return null;
  return { char: match[1][0] as string, length: match[1].length };
}

function isFenceCloser(line: string, fence: Fence): boolean {
  const match = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return match?.[1] !== undefined && match[1][0] === fence.char && match[1].length >= fence.length;
}

function taskItemText(line: string): string | null {
  const match = TASK_ITEM_RE.exec(line);
  const text = match?.[4]?.trim();
  return text ? text : null;
}

/**
 * Extract the checklist-bearing sections of a repo PR template:
 * markdown headings (levels 1-6, outside fenced code) whose body has
 * at least one task-list item (`- [ ] …` and friends). Sections
 * titled `Linked Issue`, `What and why`, or `How it was tested` are
 * skipped — those are generated from the chain inputs, not copied.
 */
export function extractChecklistSections(template: string): ChecklistSection[] {
  const sections: ChecklistSection[] = [];
  let current: { title: string; level: number; lines: string[]; hasTask: boolean } | null = null;
  let fence: Fence | null = null;
  const flush = () => {
    if (!current) return;
    const title = current.title;
    const normalized = title
      .trim()
      .replace(/[:\s]+$/, "")
      .toLowerCase();
    if (current.hasTask && !SKIPPED_SECTION_TITLES.has(normalized)) {
      const body = current.lines.join("\n").trim();
      sections.push({ title, level: current.level, body });
    }
    current = null;
  };
  for (const line of template.split("\n")) {
    const before = fence;
    if (fence) {
      if (isFenceCloser(line, fence)) fence = null;
    } else {
      fence = fenceOpener(line);
    }
    const heading = before === null ? HEADING_RE.exec(line) : null;
    if (heading?.[2]) {
      flush();
      const title = heading[2].replace(/\s+#+\s*$/, "").trim();
      current = { title, level: (heading[1] as string).length, lines: [], hasTask: false };
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
    if (before === null && taskItemText(line) !== null) current.hasTask = true;
  }
  flush();
  return sections;
}

/** Every task-item text across `sections`, in order. */
export function checklistItemTexts(sections: readonly ChecklistSection[]): string[] {
  const texts: string[] = [];
  for (const section of sections) {
    let fence: Fence | null = null;
    for (const line of section.body.split("\n")) {
      const before = fence;
      if (fence) {
        if (isFenceCloser(line, fence)) fence = null;
      } else {
        fence = fenceOpener(line);
      }
      if (before !== null) continue;
      const text = taskItemText(line);
      if (text !== null) texts.push(text);
    }
  }
  return texts;
}

/**
 * Render checklist sections with `checks` marked (`- [x]`). A note is
 * appended after the item text: directly when the item ends in `:`
 * (`item: note`), with an em dash otherwise (`item — note`). Items
 * without a check stay untouched. An unknown item throws naming it
 * and listing every available item text.
 */
export function renderChecklistSections(
  sections: readonly ChecklistSection[],
  checks: readonly CheckInput[],
): string {
  const available = checklistItemTexts(sections);
  const availableSet = new Set(available);
  const unknown = checks.filter((check) => !availableSet.has(check.item.trim()));
  if (unknown.length > 0) {
    throw new Error(
      `unknown checklist item(s): ${unknown.map((c) => c.item).join(", ")}. ` +
        `Available checklist items: ${available.length > 0 ? available.join(", ") : "(none)"}`,
    );
  }
  const byItem = new Map<string, CheckInput>();
  for (const check of checks) byItem.set(check.item.trim(), check);
  return sections
    .map((section) => {
      const lines = section.body.length > 0 ? section.body.split("\n") : [];
      const rendered = lines.map((line) => {
        const match = TASK_ITEM_RE.exec(line);
        const text = match?.[4]?.trim();
        if (!match || !text) return line;
        const check = byItem.get(text);
        if (!check) return line;
        const note = check.note?.trim();
        const suffix = note ? (text.endsWith(":") ? ` ${note}` : ` — ${note}`) : "";
        return `${match[1]}[x]${match[3]}${text}${suffix}`;
      });
      const heading = `${"#".repeat(section.level)} ${section.title}`;
      return rendered.length > 0 ? `${heading}\n\n${rendered.join("\n")}` : heading;
    })
    .join("\n\n");
}

/**
 * Read the marked items back out of an existing PR body (used by
 * refresh): checked task lines whose text matches a known item, by
 * prefix. The remainder after the item — past an optional em dash —
 * becomes the note. Inside the `Type` section, only rows whose label
 * starts with a commit type are skipped: `markTypeCheckbox` re-marks
 * those deterministically on every render, so recovering them as a
 * manual check would let an identical label in another section (e.g.
 * `Test plan`) be marked too. Any other checked item in `Type` (e.g.
 * `Breaking change`) is recovered as a manual check with its note. A
 * checked duplicate outside `Type` is still recovered.
 */
export function markedChecksFromBody(
  sections: readonly ChecklistSection[],
  body: string,
): CheckInput[] {
  const known = [...checklistItemTexts(sections)].sort((a, b) => b.length - a.length);
  const checks: CheckInput[] = [];
  let fence: Fence | null = null;
  let inTypeSection = false;
  for (const line of body.split("\n")) {
    const before = fence;
    if (fence) {
      if (isFenceCloser(line, fence)) fence = null;
    } else {
      fence = fenceOpener(line);
    }
    if (before !== null) continue;
    const heading = HEADING_RE.exec(line);
    if (heading?.[2]) {
      const title = heading[2]
        .replace(/\s#+\s*$/, "")
        .trim()
        .replace(/[:\s]+$/, "")
        .toLowerCase();
      inTypeSection = title === "type";
      continue;
    }
    const match = /^\s*[-*+]\s+\[[xX]\]\s+(.*\S)\s*$/.exec(line);
    const text = match?.[1]?.trim();
    if (!text) continue;
    if (inTypeSection && labelStartsWithAnyCommitType(text)) continue;
    for (const item of known) {
      if (text === item) {
        checks.push({ item });
        break;
      }
      if (!text.startsWith(item)) continue;
      let rest = text.slice(item.length);
      if (!/^\s/.test(rest)) continue;
      rest = rest.trim();
      if (rest.startsWith("—") || rest.startsWith("–") || rest.startsWith("-")) {
        rest = rest.slice(1).trim();
      }
      checks.push(rest.length > 0 ? { item, note: rest } : { item });
      break;
    }
  }
  return checks;
}

/** Generic transversal checklist items (the skill base template). */
export const GENERIC_CHECKLIST_ITEMS = [
  "CI passes (tests, lint, typecheck)",
  "Formatting checked",
  "No secrets or credentials added",
  "Behavior changes covered by tests",
  "No unrelated changes outside the requested scope",
] as const;

/** The generic base Checklist section, rendered all-unchecked by default. */
export const GENERIC_CHECKLIST_SECTION: ChecklistSection = {
  title: "Checklist",
  level: 2,
  body: GENERIC_CHECKLIST_ITEMS.map((item) => `- [ ] ${item}`).join("\n"),
};

/** Render the generic base Checklist, marking `checks` when supplied. */
export function renderGenericChecklist(checks: readonly CheckInput[] = []): string {
  return renderChecklistSections([GENERIC_CHECKLIST_SECTION], checks);
}

function resolveChecklistSections(input: {
  repoTemplate?: string | null;
  checklistSections?: readonly ChecklistSection[];
}): ChecklistSection[] {
  if (input.checklistSections && input.checklistSections.length > 0) {
    return [...input.checklistSections];
  }
  if (input.repoTemplate && input.repoTemplate.trim().length > 0) {
    const extracted = extractChecklistSections(input.repoTemplate);
    if (extracted.length > 0) return extracted;
  }
  return [GENERIC_CHECKLIST_SECTION];
}

function checklistTextForMainPr(input: {
  repoTemplate?: string | null;
  checklistSections?: readonly ChecklistSection[];
  checks?: readonly CheckInput[];
  commitTypes?: readonly CommitType[];
}): string {
  const rendered = renderChecklistSections(resolveChecklistSections(input), input.checks ?? []);
  let marked = rendered;
  for (const type of new Set(input.commitTypes ?? [])) {
    marked = markTypeCheckbox(marked, type);
  }
  return marked;
}

// ---------------------------------------------------------------------------
// Description sections (What and why / How it was tested)
// ---------------------------------------------------------------------------

function singleDescriptionSections(layer: LayerBodyLayer): string {
  const parsed = parseDescriptionSections(layer.commit.body ?? "");
  return [
    `## What and why\n\n${parsed.whatAndWhy ?? NOT_PROVIDED}`,
    `## How it was tested\n\n${parsed.howItWasTested ?? NOT_PROVIDED}`,
  ].join("\n\n");
}

/** Error thrown when a chain body is not exactly `[whatAndWhy, tested]`. */
export const CHAIN_BODY_SHAPE_ERROR =
  "body must be exactly two non-empty strings [whatAndWhy, tested]";

/**
 * Validate an optional chain body: exactly two non-empty strings
 * `[whatAndWhy, tested]`. Returns the trimmed pair, or `undefined`
 * when no body was supplied. Throws {@link CHAIN_BODY_SHAPE_ERROR}
 * for any other shape.
 */
export function normalizeChainBody(body: unknown): [string, string] | undefined {
  if (body === undefined || body === null) return undefined;
  if (
    !Array.isArray(body) ||
    body.length !== 2 ||
    typeof body[0] !== "string" ||
    typeof body[1] !== "string" ||
    body[0].trim().length === 0 ||
    body[1].trim().length === 0
  ) {
    throw new Error(CHAIN_BODY_SHAPE_ERROR);
  }
  return [body[0].trim(), body[1].trim()];
}

/** Tracker description sections from the whole-chain body (S2). */
function chainDescriptionSections(body: readonly [string, string]): string {
  return [`## What and why\n\n${body[0]}`, `## How it was tested\n\n${body[1]}`].join("\n\n");
}

/**
 * Compact tracker fallback without a chain body (S3): one line per
 * layer (`#PR subject`, PR number when known), no per-layer prose;
 * test evidence lives on each layer PR.
 */
function compactDescriptionSections(layers: readonly LayerBodyLayer[]): string {
  const lines = layers.map((layer) => {
    const subject = layer.title.replace(/\s*\n\s*/g, " ").trim();
    const prefix = layer.prNumber != null ? `#${layer.prNumber} ` : "";
    return `- ${prefix}${subject}`;
  });
  return [
    `## What and why\n\n${lines.join("\n") || NOT_PROVIDED}`,
    "## How it was tested\n\nSee the layer PRs listed above for per-layer test evidence.",
  ].join("\n\n");
}

function baseSections(input: {
  isMainPr: boolean;
  issueNumber?: number | null | undefined;
  description: string;
}): string {
  const parts: string[] = [];
  if (input.isMainPr && input.issueNumber != null) {
    parts.push(`## Linked Issue\n\nCloses #${input.issueNumber}`);
  }
  parts.push(input.description);
  return parts.join("\n\n");
}

/** Base sections + generated block, with checklist sections at the very end. */
function assembleBody(head: string, generated: string[], checklist: string | null): string {
  const block = `<!-- chained-pr:generated -->\n${generated.join("\n")}`;
  const base = `${head}\n\n---\n\n${block}\n`;
  return checklist === null ? base : `${base}\n---\n\n${checklist}\n`;
}

// ---------------------------------------------------------------------------
// Generated block helpers
// ---------------------------------------------------------------------------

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

interface DiagramOptions {
  baseBranch: string;
  markerBranch: string | null;
  trackerBranch?: string | null;
  trackerPrNumber?: number | null;
}

/**
 * Nested chain overview tree in a ```text fence: the root base branch,
 * then one indent level (4 spaces) per child — the tracker under the
 * root for feature chains, then one level per layer. Every line
 * starts with `└── ` at its indent, except the current PR, which
 * starts with `📍 `.
 */
export function renderChainDiagram(
  layers: readonly LayerBodyLayer[],
  options: DiagramOptions,
): string {
  const lines = ["```text", options.baseBranch];
  let depth = 1;
  const pushLine = (markerBranch: string, content: string) => {
    const marker = options.markerBranch === markerBranch ? "📍" : "└──";
    lines.push(`${"    ".repeat(depth)}${marker} ${content}`);
    depth += 1;
  };
  if (options.trackerBranch) {
    pushLine(
      options.trackerBranch,
      `${prLabel(options.trackerPrNumber)} ${options.trackerBranch} (tracker, draft)`,
    );
  }
  for (const layer of layers) {
    pushLine(layer.branch, `${prLabel(layer.prNumber)} ${escapeCell(layer.description)}`);
  }
  lines.push("```");
  return lines.join("\n");
}

/** Render one layer PR body: base sections + generated block. */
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

  const rootBranch =
    input.chainBaseBranch ??
    (isFeatureChain ? (input.baseBranch ?? "main") : layerIndex === 0 ? baseBranch : "main");

  const generated = [
    "## Chain Context",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Chain | \`${sourceBranch}\` |`,
    isFeatureChain
      ? `| Tracker PR | ${prLabel(mainPrNumber)} |`
      : `| Main PR | ${prLabel(mainPrNumber)} |`,
    `| Position | ${layer.position} of ${total} |`,
    `| Base | \`${baseBranch}\` |`,
    `| Depends on | ${previous ? prLabel(previous.prNumber) : "—"} |`,
    `| Follow-up | ${next ? prLabel(next.prNumber) : "—"} |`,
    `| Review budget | ${changedLines} changed lines / 400 |`,
    `| Starts at | \`${startsAt}\` |`,
    `| Ends with | \`${endsWith}\` |`,
    "",
    "## Chain Overview",
    "",
    renderChainDiagram(layers, {
      baseBranch: rootBranch,
      markerBranch: layer.branch,
      trackerBranch: isFeatureChain ? trackerBranch : null,
      trackerPrNumber: mainPrNumber,
    }),
  ];

  const head = baseSections({
    isMainPr: isMainLayer,
    issueNumber: input.issueNumber,
    description: singleDescriptionSections(layer),
  });
  const checklist = isMainLayer
    ? checklistTextForMainPr({ ...input, commitTypes: [layer.type] })
    : null;
  return assembleBody(head, generated, checklist);
}

/** Render the feature-branch-chain tracker PR body (the chain's main PR). */
export function renderTrackerBody(input: RenderTrackerBodyInput): string {
  const { layers, sourceBranch } = input;
  const trackerBranch = input.trackerBranch ?? `${sourceBranch}-tracker`;
  const baseBranch = input.baseBranch ?? "main";
  const trackerPrNumber = input.trackerPrNumber ?? input.mainPrNumber ?? null;

  const allFiles = layers.flatMap((layer) => layer.files ?? []);
  const grand = sumFiles(allFiles);

  const generated = [
    "## Chain Context",
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Chain | \`${sourceBranch}\` |`,
    `| Tracker PR | ${prLabel(trackerPrNumber)} (this tracker PR) |`,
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
  ];

  const chainBody = normalizeChainBody(input.body);
  const head = baseSections({
    isMainPr: true,
    issueNumber: input.issueNumber,
    description: chainBody
      ? chainDescriptionSections(chainBody)
      : compactDescriptionSections(layers),
  });
  const checklist = checklistTextForMainPr({
    ...input,
    commitTypes: layers.map((layer) => layer.type),
  });
  return assembleBody(head, generated, checklist);
}
