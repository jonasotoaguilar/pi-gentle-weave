/**
 * Repo-wide comment audit (the pure core): runs the whole-file pipeline (`write`-style
 * classify, then every file-scope detector) over candidate files supplied by the caller —
 * either `{file, text}` pairs or bare paths read through the deps callbacks — and adds a
 * per-file comment-density metric. No I/O, no Pi imports; filesystem and git access live in
 * `audit-fs.ts`.
 *
 * Density (audit-only metric, `CQ-AUDIT-DENSITY`, deliberately not a catalog rule): over
 * non-blank, mutually exclusive lines, `densityPct = commentLines / (commentLines +
 * codeLines) * 100` rounded to one decimal (SonarQube-style share). Blank lines count on
 * neither side; directive-comment and license/copyright header lines are excluded from the
 * comment side (a code line carrying a trailing directive still counts as code), and
 * generated files are skipped entirely.
 * Thresholds are convention-calibrated advisories, not outcome-validated defect claims:
 * gated on at least 50 code lines, `>= 50%` warns (more comment lines than code) and
 * `40% <= density < 50%` informs (see `docs/features/content-quality/README.md`).
 */

import { isDirectiveComment, isExcludedPath } from "./classify/exclusions.ts";
import { classify } from "./classify/surface.ts";
import { detectFindings } from "./detect/registry.ts";
import type { Finding } from "./detect/types.ts";
import type { ChangedHunk } from "./extract/changes.ts";
import { type LanguageProfile, profileForPath } from "./extract/languages.ts";
import { scan } from "./extract/lexer.ts";
import type { ExtractedComment, ExtractedString, LexerResult } from "./extract/types.ts";
import {
  DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES,
  RULES,
  RULES_BY_ID,
  type RuleSeverity,
} from "./policy/catalog.ts";
import { type ContentQualityProfile, isRuleEnabled } from "./policy/profile.ts";

export interface AuditDeps {
  fileExists(path: string): boolean;
  readFile(path: string): string | null;
}

/** One candidate file: inline text, or a bare path read through `deps.readFile`. */
export type AuditFileCandidate = string | { file: string; text: string };

export interface AuditMetadata {
  /** ISO timestamp stamped on the report. */
  now: string;
  /** Full commit SHA, or `unknown` outside git. */
  commit: string;
  /** Branch name, or `unknown` outside git / detached HEAD. */
  branch: string;
  dirty: boolean;
  /** Git ref the diff-mode audit compared against, when set. */
  base?: string;
}

export interface AuditLimits {
  /** Files larger than this (bytes) are skipped. Default 256 KiB. */
  maxFileBytes?: number;
  /** Cap on files actually scanned. Default 2000. */
  maxFiles?: number;
  /** Cap on findings listed in the result/report. Default 500. */
  maxFindings?: number;
}

export interface RunCommentAuditInput {
  files: readonly AuditFileCandidate[];
  profile: ContentQualityProfile;
  metadata: AuditMetadata;
  deps?: AuditDeps;
  limits?: AuditLimits;
  /** Diff hunks (diff mode): when provided, hunk-only rules run against them. */
  hunks?: readonly ChangedHunk[];
}

export interface FileDensity {
  file: string;
  /** All physical lines in the file. */
  totalLines: number;
  /** Non-blank lines containing code (a trailing inline comment still counts as code). */
  codeLines: number;
  /** Non-blank comment-only lines, including doc comments and docstring strings. */
  commentLines: number;
  /** Subset of `commentLines` contributed by doc comments/docstring strings. */
  docLines: number;
  /** `commentLines / (commentLines + codeLines) * 100`, one decimal; 0 when the denominator is 0. */
  densityPct: number;
}

export interface AuditFinding {
  ruleId: string;
  severity: RuleSeverity;
  file: string;
  line: number;
  endLine: number;
  message: string;
  match: string;
  evidence: string;
}

export interface AuditResult {
  metadata: AuditMetadata;
  filesScanned: number;
  filesSkipped: number;
  fileCapTruncated: boolean;
  /** Per-file density for every scanned file, sorted by file. */
  densities: FileDensity[];
  /** Listed findings (capped at `findingsLimit`), in deterministic audit order. */
  findings: AuditFinding[];
  totalFindings: number;
  findingsLimit: number;
  truncatedFindings: boolean;
  totalsBySeverity: Record<RuleSeverity, number>;
  countsByRule: Record<string, number>;
  evaluatedRuleIds: string[];
  notEvaluatedRuleIds: string[];
}

export interface AuditSummary {
  text: string;
  totals: Record<RuleSeverity, number>;
  totalFindings: number;
  filesScanned: number;
  filesSkipped: number;
  densityWarnings: number;
  densityInfos: number;
  topFiles: { file: string; count: number }[];
  reportPath: string;
}

/** Audit-only density finding id. Not in the catalog and not part of skill rule parity. */
export const AUDIT_DENSITY_RULE_ID = "CQ-AUDIT-DENSITY";

/**
 * Hunk-only catalog rules the audit cannot evaluate without an edit (keyed to the catalog):
 * CQ-COM-008 and CQ-DST-001 compare unchanged comments against changed code, which a
 * whole-repo snapshot has no notion of. They are listed as not evaluated, never run here.
 */
export const HUNK_ONLY_RULE_IDS: readonly string[] = ["CQ-COM-008", "CQ-DST-001"];

/** Catalog rules with whole-file meaning, derived from the catalog minus the hunk-only set. */
export const FILE_SCOPE_RULE_IDS: readonly string[] = RULES.filter(
  (rule) => !HUNK_ONLY_RULE_IDS.includes(rule.id),
).map((rule) => rule.id);

export const DEFAULT_AUDIT_MAX_FILE_BYTES = 256 * 1024;
export const DEFAULT_AUDIT_MAX_FILES = 2000;
export const DEFAULT_AUDIT_MAX_FINDINGS = 500;

/** Minimum code lines before a density finding is emitted (convention-calibrated gate). */
export const DENSITY_MIN_CODE_LINES = 50;
export const DENSITY_WARNING_PCT = 50;
export const DENSITY_INFO_PCT = 40;

/** Density table rows kept verbatim past this many files; beyond it only the top 50 by density. */
export const DENSITY_TABLE_FULL_LIMIT = 300;
export const DENSITY_TABLE_TOP_LIMIT = 50;

// Mirrors the generated-file marker the classifier applies (classify/surface.ts).
const GENERATED_MARKER = /@generated|code\s+generated|auto-?generated|do not edit/i;
const LICENSE_MARKER = /\b(?:license|licence|copyright|spdx|apache|mit|gpl|bsd|mpl)\b|\(c\)/i;

const SEVERITY_RANK: Record<RuleSeverity, number> = { error: 0, warning: 1, info: 2 };
const CATALOG_INDEX: Readonly<Record<string, number>> = Object.fromEntries(
  RULES.map((rule, index) => [rule.id, index]),
);

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeRead(deps: AuditDeps | undefined, path: string): string | null {
  if (deps === undefined || typeof deps.readFile !== "function") return null;
  try {
    const text = deps.readFile(path);
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}

function safeExists(deps: AuditDeps | undefined, path: string): boolean {
  if (deps === undefined || typeof deps.fileExists !== "function") return false;
  try {
    return deps.fileExists(path) === true;
  } catch {
    return false;
  }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Render a catalog finding message exactly as the feedback composer would, on one line. */
function renderCatalogMessage(finding: Finding): string {
  const rule = RULES_BY_ID[finding.ruleId];
  if (rule === undefined) return collapse(`${finding.match} ${finding.evidence}`);
  return collapse(
    rule.message.replace(/\{(match|evidence|fix)\}/g, (_placeholder, name: string) => {
      if (name === "match") return finding.match;
      if (name === "evidence") return finding.evidence;
      return rule.fix;
    }),
  );
}

// ---------------------------------------------------------------------------
// Comment density
// ---------------------------------------------------------------------------

function closerFor(comment: ExtractedComment, language: LanguageProfile): string | undefined {
  const delimiter = comment.delimiter ?? "";
  const longBracket = /^--\[(=*)\[/.exec(delimiter);
  if (longBracket !== null) return `]${longBracket[1] ?? ""}]`;
  const lineBlock = (language.lineBlockComments ?? []).find((def) => def.open === delimiter);
  if (lineBlock !== undefined) return lineBlock.close;
  const block = language.blockComments.find((def) => delimiter.startsWith(def.open));
  return block?.close;
}

/**
 * Content of one comment's intersection with a physical line, with the opening delimiter
 * (first line), the closing delimiter (last line) and block-decoration `*` stripped. An
 * empty result means the line is blank inside the comment or carries delimiters only.
 */
function commentLineContent(
  segment: string,
  comment: ExtractedComment,
  line: number,
  language: LanguageProfile,
): string {
  let content = segment;
  if (line === comment.startLine && comment.delimiter !== undefined) {
    if (content.startsWith(comment.delimiter)) {
      content = content.slice(comment.delimiter.length);
    }
  }
  if (line === comment.endLine && (comment.form === "block" || comment.form === "doc-block")) {
    const close = closerFor(comment, language);
    if (close !== undefined) {
      if (content.trim() === close) return "";
      if (content.endsWith(close)) content = content.slice(0, -close.length);
    }
  }
  if (comment.form === "block" || comment.form === "doc-block") {
    if (line > comment.startLine) content = content.replace(/^\s*\* ?/, "");
  }
  return content;
}

function quoteForString(item: ExtractedString): string | null {
  if (item.quoteKind === "triple-double") return '"""';
  if (item.quoteKind === "triple-single") return "'''";
  return null;
}

function stringLineContent(segment: string, item: ExtractedString, line: number): string {
  const quote = quoteForString(item);
  let content = segment;
  if (quote !== null && line === item.startLine && content.startsWith(quote)) {
    content = content.slice(quote.length);
  }
  if (quote !== null && line === item.endLine && content.endsWith(quote)) {
    content = content.slice(0, -quote.length);
  }
  return content;
}

function isDocComment(comment: ExtractedComment): boolean {
  return comment.form === "doc-line" || comment.form === "doc-block";
}

/**
 * Compute the per-file density metric from the lexer output (pure). See the module header
 * for the formula; license-header lines (a comment in the first five lines carrying a
 * license/copyright/SPDX-style marker) and directive-comment lines are excluded from the
 * comment side, and blank or delimiter-only lines count on neither side.
 */
export function computeCommentDensity(
  file: string,
  text: string,
  language: LanguageProfile,
  scanned: LexerResult,
): FileDensity {
  const rawLines = text === "" ? [] : text.split("\n");
  if (rawLines.length > 0 && text.endsWith("\n")) rawLines.pop();
  const totalLines = rawLines.length;
  const lineStarts: number[] = [];
  let offset = 0;
  for (const raw of rawLines) {
    lineStarts.push(offset);
    offset += raw.length + 1;
  }
  const lineStart = (line: number): number => lineStarts[line - 1] ?? 0;
  const lineEnd = (line: number): number =>
    (lineStarts[line - 1] ?? 0) + (rawLines[line - 1]?.length ?? 0);

  // License/copyright header lines: the whole comment (or docstring) counts as excluded.
  const excludedLines = new Set<number>();
  const markExcluded = (startLine: number, endLine: number): void => {
    for (let line = startLine; line <= endLine; line++) excludedLines.add(line);
  };
  for (const comment of scanned.comments) {
    if (comment.startLine <= 5 && LICENSE_MARKER.test(comment.text)) {
      markExcluded(comment.startLine, comment.endLine);
    }
  }
  const docstringStrings = scanned.strings.filter(
    (item) => item.isDocstring === true && quoteForString(item) !== null,
  );
  for (const item of docstringStrings) {
    if (item.startLine <= 5 && LICENSE_MARKER.test(item.text)) {
      markExcluded(item.startLine, item.endLine);
    }
  }

  // Code lines first: commentLines counts comment-only lines, so a line carrying both
  // code and a trailing comment is a code line and never a comment line.
  const docstringSpans = docstringStrings.map((item) => ({
    start: item.startOffset,
    end: item.endOffset,
  }));
  const masked = [
    ...scanned.comments.map((comment) => ({ start: comment.startOffset, end: comment.endOffset })),
    ...docstringSpans,
  ].sort((a, b) => a.start - b.start);
  const codeLineSet = new Set<number>();
  for (let line = 1; line <= totalLines; line++) {
    const raw = rawLines[line - 1] ?? "";
    if (raw.trim() === "") continue;
    const start = lineStart(line);
    const end = lineEnd(line);
    for (let pos = start; pos < end; pos++) {
      const ch = text[pos] ?? "";
      if (/\s/.test(ch)) continue;
      if (!masked.some((span) => pos >= span.start && pos < span.end)) {
        codeLineSet.add(line);
        break;
      }
    }
  }

  const commentLines = new Set<number>();
  const docLines = new Set<number>();
  const addCommentLine = (line: number, doc: boolean): void => {
    if (excludedLines.has(line) || codeLineSet.has(line)) return;
    commentLines.add(line);
    if (doc) docLines.add(line);
  };

  for (const comment of scanned.comments) {
    for (let line = comment.startLine; line <= comment.endLine; line++) {
      if (line < 1 || line > totalLines) continue;
      const segment = text.slice(
        Math.max(comment.startOffset, lineStart(line)),
        Math.min(comment.endOffset, lineEnd(line)),
      );
      const content = commentLineContent(segment, comment, line, language);
      if (content.trim() === "") continue;
      if (
        isDirectiveComment(content, DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES) ||
        isDirectiveComment(segment, DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES)
      ) {
        continue;
      }
      addCommentLine(line, isDocComment(comment));
    }
  }
  for (const item of docstringStrings) {
    for (let line = item.startLine; line <= item.endLine; line++) {
      if (line < 1 || line > totalLines) continue;
      const segment = text.slice(
        Math.max(item.startOffset, lineStart(line)),
        Math.min(item.endOffset, lineEnd(line)),
      );
      const content = stringLineContent(segment, item, line);
      if (content.trim() === "") continue;
      addCommentLine(line, true);
    }
  }

  const codeLines = codeLineSet.size;

  const commentCount = commentLines.size;
  const denominator = commentCount + codeLines;
  return {
    file,
    totalLines,
    codeLines,
    commentLines: commentCount,
    docLines: [...docLines].filter((line) => commentLines.has(line)).length,
    densityPct: denominator === 0 ? 0 : round1((commentCount / denominator) * 100),
  };
}

function densityFinding(entry: FileDensity): AuditFinding | null {
  if (entry.codeLines < DENSITY_MIN_CODE_LINES) return null;
  const pct = entry.densityPct.toFixed(1);
  const counts = `${entry.commentLines} comment / ${entry.codeLines} code`;
  if (entry.densityPct >= DENSITY_WARNING_PCT) {
    return {
      ruleId: AUDIT_DENSITY_RULE_ID,
      severity: "warning",
      file: entry.file,
      line: 1,
      endLine: 1,
      message: `Comment density ${pct}%: more comment lines than code (${counts}). Review for over-commenting.`,
      match: `${pct}%`,
      evidence: counts,
    };
  }
  if (entry.densityPct >= DENSITY_INFO_PCT) {
    return {
      ruleId: AUDIT_DENSITY_RULE_ID,
      severity: "info",
      file: entry.file,
      line: 1,
      endLine: 1,
      message: `Comment density ${pct}% (${counts}): review whether every comment adds non-obvious value.`,
      match: `${pct}%`,
      evidence: counts,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Audit core
// ---------------------------------------------------------------------------

function compareAuditFindings(a: AuditFinding, b: AuditFinding): number {
  const rank = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
  if (rank !== 0) return rank;
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  const catalog =
    (CATALOG_INDEX[a.ruleId] ?? RULES.length) - (CATALOG_INDEX[b.ruleId] ?? RULES.length);
  if (catalog !== 0) return catalog;
  if (a.endLine !== b.endLine) return a.endLine - b.endLine;
  return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
}

/**
 * Run the repo-wide audit over the supplied candidates. Files are processed in sorted path
 * order; excluded paths, profile-less files, generated files, oversized files (256 KiB by
 * default) and unreadable paths are skipped and counted. Without hunks, hunk-only rules
 * are never run (forced off, listed as not evaluated); with hunks they run normally.
 */
export function runCommentAudit(input: RunCommentAuditInput): AuditResult {
  const profile = input.profile;
  const maxFileBytes = positiveInt(input.limits?.maxFileBytes, DEFAULT_AUDIT_MAX_FILE_BYTES);
  const maxFiles = positiveInt(input.limits?.maxFiles, DEFAULT_AUDIT_MAX_FILES);
  const maxFindings = positiveInt(input.limits?.maxFindings, DEFAULT_AUDIT_MAX_FINDINGS);
  const metadata: AuditMetadata = {
    now:
      typeof input.metadata?.now === "string" && input.metadata.now !== ""
        ? input.metadata.now
        : new Date().toISOString(),
    commit:
      typeof input.metadata?.commit === "string" && input.metadata.commit !== ""
        ? input.metadata.commit
        : "unknown",
    branch:
      typeof input.metadata?.branch === "string" && input.metadata.branch !== ""
        ? input.metadata.branch
        : "unknown",
    dirty: input.metadata?.dirty === true,
    ...(typeof input.metadata?.base === "string" && input.metadata.base !== ""
      ? { base: input.metadata.base }
      : {}),
  };

  const candidates: { file: string; text?: string }[] = [];
  for (const entry of input.files ?? []) {
    if (typeof entry === "string") {
      if (entry !== "") candidates.push({ file: entry });
    } else if (isRecord(entry) && typeof entry.file === "string" && entry.file !== "") {
      candidates.push({
        file: entry.file,
        ...(typeof entry.text === "string" ? { text: entry.text } : {}),
      });
    }
  }
  candidates.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const auditProfile: ContentQualityProfile =
    isRecord(profile) && typeof profile.enabled === "boolean" ? profile : { ...profile };
  const fileTexts: Record<string, string> = {};
  const densities: FileDensity[] = [];
  const allItems: ReturnType<typeof classify> = [];
  let filesScanned = 0;
  let filesSkipped = 0;
  let fileCapTruncated = false;
  const seenFiles = new Set<string>();

  for (const candidate of candidates) {
    const { file } = candidate;
    if (seenFiles.has(file)) continue;
    seenFiles.add(file);
    if (filesScanned >= maxFiles) {
      filesSkipped++;
      fileCapTruncated = true;
      continue;
    }
    if (isExcludedPath(file, auditProfile.exclusions ?? [])) {
      filesSkipped++;
      continue;
    }
    const text = candidate.text ?? safeRead(input.deps, file);
    if (text === null || byteLength(text) > maxFileBytes) {
      filesSkipped++;
      continue;
    }
    const head = text.split("\n").slice(0, 5).join("\n");
    if (GENERATED_MARKER.test(head)) {
      filesSkipped++;
      continue;
    }
    // The repo-wide text view also holds files without a language profile (docs): a comment
    // naming a doc file, or a symbol documented only there, is not a missing reference.
    fileTexts[file] = text;
    const language = profileForPath(file);
    if (language === null) {
      filesSkipped++;
      continue;
    }
    filesScanned++;
    const scanned = scan(language, text);
    densities.push(computeCommentDensity(file, text, language, scanned));
    allItems.push(
      ...classify({
        file,
        text,
        language,
        items: scanned,
        change: { added: text, wholeFile: true },
        origin: { toolCallId: "comments_audit", toolName: "comments_audit" },
        // Whole-file evaluation: the per-call byte bound is for edit deltas, not snapshots.
        profile: { ...auditProfile, maxContentBytesPerCall: Number.MAX_SAFE_INTEGER },
      }),
    );
  }

  const hasHunks = input.hunks !== undefined;
  const candidateFiles = new Set(Object.keys(fileTexts));
  // Diff mode: only hunks for candidate files reach the detectors.
  const hunks: ChangedHunk[] = hasHunks
    ? (input.hunks ?? []).filter((hunk) => candidateFiles.has(hunk.file))
    : [];
  const detectProfile: ContentQualityProfile = hasHunks
    ? auditProfile
    : {
        ...auditProfile,
        rules: {
          ...auditProfile.rules,
          ...Object.fromEntries(HUNK_ONLY_RULE_IDS.map((ruleId) => [ruleId, "off" as const])),
        },
      };
  const fileExists = (path: string): boolean =>
    Object.hasOwn(fileTexts, path) || safeExists(input.deps, path);
  const readFile = (path: string): string | null =>
    Object.hasOwn(fileTexts, path) ? (fileTexts[path] ?? null) : safeRead(input.deps, path);

  const catalogFindings: AuditFinding[] = detectFindings({
    items: allItems,
    hunks,
    profile: detectProfile,
    fileExists,
    readFile,
    fileTexts,
  }).map((finding) => ({
    ruleId: finding.ruleId,
    severity: RULES_BY_ID[finding.ruleId]?.severity ?? "warning",
    file: finding.file,
    line: finding.startLine,
    endLine: finding.endLine,
    message: renderCatalogMessage(finding),
    match: finding.match,
    evidence: finding.evidence,
  }));

  const densityFindings = densities
    .map((entry) => densityFinding(entry))
    .filter((finding): finding is AuditFinding => finding !== null);

  const ordered = [...catalogFindings, ...densityFindings].sort(compareAuditFindings);

  const totalsBySeverity: Record<RuleSeverity, number> = { error: 0, warning: 0, info: 0 };
  const countsByRule: Record<string, number> = {};
  for (const finding of ordered) {
    totalsBySeverity[finding.severity]++;
    countsByRule[finding.ruleId] = (countsByRule[finding.ruleId] ?? 0) + 1;
  }

  const evaluatedRuleIds = [
    ...FILE_SCOPE_RULE_IDS.filter((ruleId) => isRuleEnabled(auditProfile, ruleId)),
    ...(hasHunks ? HUNK_ONLY_RULE_IDS.filter((ruleId) => isRuleEnabled(auditProfile, ruleId)) : []),
  ];
  const notEvaluatedRuleIds = hasHunks
    ? []
    : RULES.filter((rule) => HUNK_ONLY_RULE_IDS.includes(rule.id)).map((rule) => rule.id);

  return {
    metadata,
    filesScanned,
    filesSkipped,
    fileCapTruncated,
    densities,
    findings: ordered.slice(0, maxFindings),
    totalFindings: ordered.length,
    findingsLimit: maxFindings,
    truncatedFindings: ordered.length > maxFindings,
    totalsBySeverity,
    countsByRule,
    evaluatedRuleIds,
    notEvaluatedRuleIds,
  };
}

// ---------------------------------------------------------------------------
// Report and summary
// ---------------------------------------------------------------------------

function densityTableRows(result: AuditResult): { rows: FileDensity[]; omitted: number } {
  const rows = result.densities.filter((entry) => entry.codeLines > 0);
  rows.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  if (rows.length <= DENSITY_TABLE_FULL_LIMIT) return { rows, omitted: 0 };
  const top = [...rows]
    .sort((a, b) => b.densityPct - a.densityPct || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .slice(0, DENSITY_TABLE_TOP_LIMIT);
  top.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return { rows: top, omitted: rows.length - top.length };
}

/** Render the dated, commit-stamped Markdown audit report. */
export function formatAuditReport(result: AuditResult): string {
  const { metadata } = result;
  const lines: string[] = [
    "# Comments audit",
    "",
    `- Date: ${metadata.now}`,
    `- Commit: ${metadata.commit} (branch ${metadata.branch}, ${metadata.dirty ? "dirty" : "clean"})`,
    ...(metadata.base !== undefined ? [`- Base: ${metadata.base}`] : []),
    `- Files scanned: ${result.filesScanned}`,
    `- Files skipped: ${result.filesSkipped}`,
    `- Rules evaluated: ${result.evaluatedRuleIds.join(", ") || "none"}`,
    `- Not evaluated (edit-time only): ${result.notEvaluatedRuleIds.join(", ") || "none"}`,
    `- Totals: error ${result.totalsBySeverity.error}, warning ${result.totalsBySeverity.warning}, info ${result.totalsBySeverity.info} (${result.totalFindings} findings)`,
  ];
  if (result.fileCapTruncated) {
    lines.push("- File cap reached: scanned-file limit hit; remaining files were skipped.");
  }
  lines.push("", "## Findings by rule", "", "| Rule | Count |", "| --- | --- |");
  const listedRules = new Set<string>();
  const pushRuleRow = (ruleId: string): void => {
    if (listedRules.has(ruleId)) return;
    listedRules.add(ruleId);
    lines.push(`| ${ruleId} | ${result.countsByRule[ruleId] ?? 0} |`);
  };
  for (const ruleId of result.evaluatedRuleIds) pushRuleRow(ruleId);
  for (const rule of RULES) {
    if ((result.countsByRule[rule.id] ?? 0) > 0) pushRuleRow(rule.id);
  }
  if ((result.countsByRule[AUDIT_DENSITY_RULE_ID] ?? 0) > 0) pushRuleRow(AUDIT_DENSITY_RULE_ID);
  for (const ruleId of Object.keys(result.countsByRule).sort()) pushRuleRow(ruleId);

  lines.push(
    "",
    "## Comment density by file",
    "",
    "Density is convention-calibrated advisory evidence, not a catalog rule: " +
      "`comment / (comment + code)` over non-blank lines, gated at 50 code lines " +
      "(info at 40%, warning at 50%).",
    "",
    "| file | total | code | comment | doc | density% |",
    "| --- | --- | --- | --- | --- | --- |",
  );
  const { rows, omitted } = densityTableRows(result);
  for (const entry of rows) {
    lines.push(
      `| ${entry.file} | ${entry.totalLines} | ${entry.codeLines} | ${entry.commentLines} | ${entry.docLines} | ${entry.densityPct.toFixed(1)} |`,
    );
  }
  if (omitted > 0) {
    lines.push(
      "",
      `_Density table truncated: showing the top ${rows.length} files by density of ${rows.length + omitted}; ${omitted} files omitted._`,
    );
  }

  lines.push("", "## Findings", "");
  if (result.findings.length === 0) {
    lines.push("No findings.");
  } else {
    const byFile = new Map<string, AuditFinding[]>();
    for (const finding of result.findings) {
      const group = byFile.get(finding.file) ?? [];
      group.push(finding);
      byFile.set(finding.file, group);
    }
    for (const [file, findings] of byFile) {
      lines.push(`### ${file}`, "");
      for (const finding of findings) {
        lines.push(`- L${finding.line} ${finding.severity} ${finding.ruleId} ${finding.message}`);
      }
      lines.push("");
    }
  }
  if (result.truncatedFindings) {
    lines.push(
      `_Truncated: showing first ${result.findings.length} of ${result.totalFindings} findings (limit ${result.findingsLimit})._`,
      "",
    );
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

/** Build the compact tool summary: totals, density counts, top files and the report path. */
export function summarizeAudit(result: AuditResult, reportPath: string): AuditSummary {
  const counts = new Map<string, number>();
  for (const finding of result.findings)
    counts.set(finding.file, (counts.get(finding.file) ?? 0) + 1);
  const topFiles = [...counts.entries()]
    .map(([file, count]) => ({ file, count }))
    .sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .slice(0, 5);
  const densityWarnings = result.findings.filter(
    (finding) => finding.ruleId === AUDIT_DENSITY_RULE_ID && finding.severity === "warning",
  ).length;
  const densityInfos = result.findings.filter(
    (finding) => finding.ruleId === AUDIT_DENSITY_RULE_ID && finding.severity === "info",
  ).length;

  const textLines = [
    `comments_audit: ${result.filesScanned} files scanned, ${result.filesSkipped} skipped; ` +
      `${result.totalFindings} findings (error ${result.totalsBySeverity.error}, warning ${result.totalsBySeverity.warning}, info ${result.totalsBySeverity.info}).`,
  ];
  if (densityWarnings > 0 || densityInfos > 0) {
    textLines.push(
      `Density findings: ${densityWarnings} warning, ${densityInfos} info (convention-calibrated advisory).`,
    );
  }
  if (topFiles.length > 0) {
    textLines.push(
      "Top files by findings:",
      ...topFiles.map((entry) => `- ${entry.file} (${entry.count})`),
    );
  } else {
    textLines.push("Top files by findings: none");
  }
  const diffMode = result.metadata.base !== undefined || result.notEvaluatedRuleIds.length === 0;
  textLines.push(`report: ${reportPath}`);
  if (diffMode) {
    textLines.push(
      `Read the report selectively; diff mode${result.metadata.base !== undefined ? ` against base ${result.metadata.base}` : ""}: hunk-only rules were evaluated from the diff.`,
    );
  } else {
    textLines.push(
      `Read the report selectively; hunk-only rules ${result.notEvaluatedRuleIds.join(", ") || "none"} are edit-time only and were not evaluated.`,
    );
  }
  textLines.push("Advisory only: no code was edited and nothing was blocked.");

  return {
    text: textLines.join("\n"),
    totals: { ...result.totalsBySeverity },
    totalFindings: result.totalFindings,
    filesScanned: result.filesScanned,
    filesSkipped: result.filesSkipped,
    densityWarnings,
    densityInfos,
    topFiles,
    reportPath,
  };
}
