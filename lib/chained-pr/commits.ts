/**
 * Conventional-commit parsing for the chained-PR core.
 *
 * Pure and Pi-independent: no process execution, no filesystem access.
 * One commit becomes one chained-PR layer (see `./layers.ts`); commits
 * that are merges or do not follow the conventional-commit format are
 * rejected with concrete messages naming every offending commit.
 */

export const COMMIT_TYPES = [
  "build",
  "chore",
  "ci",
  "docs",
  "feat",
  "fix",
  "perf",
  "refactor",
  "revert",
  "style",
  "test",
] as const;

export type CommitType = (typeof COMMIT_TYPES)[number];

/** Conventional-commit subject per branch-pr: `type[(scope)][!]: description`. */
export const CONVENTIONAL_COMMIT_RE =
  /^(build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(\([a-z0-9._-]+\))?!?: .+/;

/**
 * Human-oriented rendering of {@link CONVENTIONAL_COMMIT_RE} for guard and
 * refusal messages: the scope is optional lowercase `a-z0-9._-` only, with
 * no commas or spaces. `description` here is always the conventional
 * *subject* description (the text after `: `), never a commit body section.
 */
export const CONVENTIONAL_SUBJECT_FORMAT =
  `type(scope): description or type: description \u2014 type one of ${COMMIT_TYPES.join(", ")}; ` +
  `(scope) optional lowercase a-z0-9._- only (no commas or spaces); ! optional breaking-change marker; ` +
  `subject description required after ": " (e.g. "feat(core): add export")`;

export interface RawCommitInput {
  sha: string;
  subject: string;
  /** Commit message body (everything after the subject); defaults to `""`. */
  body?: string;
  /** Parent SHAs when known; more than one parent means a merge commit. */
  parents?: readonly string[];
}

export interface ParsedCommit {
  sha: string;
  subject: string;
  type: CommitType;
  scope: string | null;
  breaking: boolean;
  description: string;
  /** Commit message body; `""` when the commit has none. */
  body: string;
}

export interface CommitOffender {
  sha: string;
  subject: string;
  reason: string;
}

/** Thrown when one or more commits cannot become chain layers. */
export class InvalidCommitsError extends Error {
  readonly offenders: readonly CommitOffender[];

  constructor(offenders: readonly CommitOffender[]) {
    super(
      offenders
        .map((offender) => `commit ${offender.sha} "${offender.subject}": ${offender.reason}`)
        .join("\n"),
    );
    this.name = "InvalidCommitsError";
    this.offenders = offenders;
  }
}

const MERGE_SUBJECT_RE = /^Merge\b/;

/** A commit is a merge when its subject says so or it has more than one parent. */
export function isMergeCommit(input: RawCommitInput): boolean {
  if (MERGE_SUBJECT_RE.test(input.subject.trim())) return true;
  return (input.parents?.length ?? 0) > 1;
}

function parseOne(input: RawCommitInput): ParsedCommit | CommitOffender {
  if (isMergeCommit(input)) {
    return {
      sha: input.sha,
      subject: input.subject,
      reason: "merge commit is not allowed in a chained PR; rebase or squash it first",
    };
  }
  const match = CONVENTIONAL_COMMIT_RE.exec(input.subject);
  if (!match?.[1]) {
    return {
      sha: input.sha,
      subject: input.subject,
      reason: `subject is not a conventional commit (expected ${CONVENTIONAL_SUBJECT_FORMAT})`,
    };
  }
  const scopeGroup = match[2];
  const separatorIndex = input.subject.indexOf(": ");
  return {
    sha: input.sha,
    subject: input.subject,
    type: match[1] as CommitType,
    scope: scopeGroup ? scopeGroup.slice(1, -1) : null,
    breaking: input.subject.slice(0, separatorIndex).endsWith("!"),
    description: input.subject.slice(separatorIndex + 2),
    body: input.body ?? "",
  };
}

/** Parse a single commit, throwing {@link InvalidCommitsError} naming it on failure. */
export function parseCommit(input: RawCommitInput): ParsedCommit {
  const parsed = parseOne(input);
  if ("reason" in parsed) throw new InvalidCommitsError([parsed]);
  return parsed;
}

/**
 * Parse every commit. All offenders (merges and malformed subjects) are
 * collected and reported together so the caller can fix them in one pass;
 * nothing is mutated by this module.
 */
export function parseCommits(inputs: readonly RawCommitInput[]): ParsedCommit[] {
  const parsedCommits: ParsedCommit[] = [];
  const offenders: CommitOffender[] = [];
  for (const input of inputs) {
    const parsed = parseOne(input);
    if ("reason" in parsed) offenders.push(parsed);
    else parsedCommits.push(parsed);
  }
  if (offenders.length > 0) throw new InvalidCommitsError(offenders);
  return parsedCommits;
}

/** True when a value is already a parsed commit (e.g. coming from `planLayers`). */
export function isParsedCommit(input: RawCommitInput | ParsedCommit): input is ParsedCommit {
  return "type" in input && "description" in input;
}
