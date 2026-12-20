/**
 * Content Quality rule catalog (proposal sections 2 and 3): the single registry of rule
 * descriptors. Feedback wording and the preventive skill derive from this file, so a rule id,
 * its kind and its message template have exactly one home.
 *
 * `objective` rules state a decidable fact, `suspect` rules are delivered as a check carrying
 * their evidence, and `preference` rules are house style that stay off unless a project enables
 * them. Default levels follow the kind: objective and suspect start at `review`, preference at
 * `off`.
 */

export type Surface = "comment" | "docstring" | "ui.copy" | "cli.text" | "agent.tool" | "docs";

export type RuleKind = "objective" | "suspect" | "preference";

export type RuleLevel = "off" | "note" | "review";

export type EvidenceTier = "experimental" | "guidance" | "editorial";

export type DetectorStrategy =
  | "lexical"
  | "structural"
  | "relational"
  | "consistency"
  | "reference";

export interface RuleDetector {
  strategy: DetectorStrategy;
  /** Descriptive, minimal parameters for the later detector tasks; no invented thresholds. */
  params: Readonly<Record<string, unknown>>;
}

export interface RuleDescriptor {
  id: string;
  surface: Surface;
  kind: RuleKind;
  level: RuleLevel;
  evidence: EvidenceTier;
  summary: string;
  rationale: string;
  detector: RuleDetector;
  excludes: readonly string[];
  fix: string;
  message: string;
}

export const SURFACES: readonly Surface[] = [
  "comment",
  "docstring",
  "ui.copy",
  "cli.text",
  "agent.tool",
  "docs",
];

/**
 * Built-in structural allowlist (proposal section 3.2): paths whose content is not authored
 * prose for a reader, so findings there would be noise. Project exclusions merge with these.
 */
export const DEFAULT_EXCLUDED_PATH_GLOBS: readonly string[] = [
  // License headers and legal notices.
  "**/LICENSE",
  "**/LICENSE.*",
  "**/COPYING",
  "**/NOTICE.*",
  // Generated files and generated directories.
  "**/*.generated.*",
  "**/generated/**",
  // Vendored and third-party trees.
  "**/vendor/**",
  "**/third_party/**",
  "**/node_modules/**",
  // Lockfiles.
  "**/*.lock",
  "**/package-lock.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/Cargo.lock",
  "**/Gemfile.lock",
  "**/poetry.lock",
  "**/composer.lock",
  // Minified bundles.
  "**/*.min.js",
  "**/*.min.css",
  "**/*.min.map",
  // Snapshots and fixtures.
  "**/*.snap",
  "**/__snapshots__/**",
  "**/fixtures/**",
  // i18n catalogs.
  "**/locales/**",
  "**/i18n/**",
  "**/*.po",
  "**/*.pot",
  "**/*.arb",
];

/**
 * Directive comments that mark a span as machine-handled rather than authored prose
 * (proposal section 3.2). A comment starting with one of these prefixes is excluded.
 */
export const DEFAULT_EXCLUDED_DIRECTIVE_PREFIXES: readonly string[] = [
  "biome-ignore",
  "@ts-expect-error",
  "type: ignore",
  "eslint-disable",
  "noqa",
  "#!",
  "go:build",
];

export const RULES: readonly RuleDescriptor[] = [
  // Comments — CQ-COM
  {
    id: "CQ-COM-001",
    surface: "comment",
    kind: "objective",
    level: "review",
    evidence: "experimental",
    summary: "A comment must not contain commented-out code.",
    rationale: "EMSE 2023 comment-smell taxonomy",
    detector: { strategy: "lexical", params: { shapes: ["assignment", "call", "block-braces"] } },
    excludes: ["code examples"],
    fix: "Remove the commented-out code; version history keeps the old code.",
    message: "This comment has the shape of code ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-COM-002",
    surface: "comment",
    kind: "objective",
    level: "review",
    evidence: "experimental",
    summary: "A comment must not be a decorative banner or an author attribution.",
    rationale: "EMSE 2023 comment-smell taxonomy",
    detector: {
      strategy: "lexical",
      params: { shapes: ["banner-separator", "author-attribution"] },
    },
    excludes: ["license headers"],
    fix: "Remove the banner or attribution tag; the surrounding code carries the meaning.",
    message: "This comment is a decorative banner or attribution ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-COM-003",
    surface: "comment",
    kind: "suspect",
    level: "review",
    evidence: "guidance",
    summary: "A TODO-style marker needs an owner or an issue reference.",
    rationale: "Google eng-practices review lens",
    detector: {
      strategy: "lexical",
      params: { markers: ["TODO", "FIXME", "XXX"], requiresAny: ["owner", "issue-reference"] },
    },
    excludes: [],
    fix: "Add an owner or issue reference, or remove the marker with the unfinished work.",
    message: "This marker may lack an owner or issue reference ({evidence}). {fix}",
  },
  {
    id: "CQ-COM-004",
    surface: "comment",
    kind: "suspect",
    level: "review",
    evidence: "experimental",
    summary: "A comment must add a fact beyond restating the adjacent code.",
    rationale: "EMSE 2023 comment-smell taxonomy",
    detector: {
      strategy: "relational",
      params: {
        relation: "comment tokens subset of annotated statement tokens",
        rationaleMarkers: "absent",
      },
    },
    excludes: ["code examples"],
    fix: "Keep it only if it adds a constraint, a unit, or a reason; otherwise delete it.",
    message: "This comment may restate the code ({evidence}). {fix}",
  },
  {
    id: "CQ-COM-005",
    surface: "comment",
    kind: "suspect",
    level: "review",
    evidence: "editorial",
    summary: "A comment must describe the artifact, not the change or the session.",
    rationale: "Google technical writing and style guide",
    detector: {
      strategy: "lexical",
      params: {
        phrases: [
          "now that",
          "as requested",
          "previously",
          "per the user",
          "as per the request",
          "in the previous step",
          "in the last step",
        ],
        verbForms: ["past-tense change verb"],
        changeVerbs: [
          "changed",
          "fixed",
          "added",
          "removed",
          "updated",
          "modified",
          "created",
          "deleted",
          "renamed",
          "moved",
          "implemented",
          "refactored",
          "dropped",
          "introduced",
        ],
        references: ["task", "phase", "ticket"],
      },
    },
    excludes: [],
    fix: "Rewrite it as a timeless fact about the code, or remove it.",
    message: "This comment may narrate a change instead of describing the code ({evidence}). {fix}",
  },
  {
    id: "CQ-COM-006",
    surface: "comment",
    kind: "suspect",
    level: "review",
    evidence: "experimental",
    summary: "A comment should reference symbols in its enclosing scope.",
    rationale: "arXiv:2010.01625 (just-in-time inconsistency detection)",
    detector: {
      strategy: "relational",
      params: { scope: "enclosing symbol and the changed file's visible scope" },
    },
    excludes: ["code examples"],
    fix: "Point it at a symbol in scope, or describe the fact without the distant name.",
    message: "This comment may name a symbol outside its scope ({evidence}). {fix}",
  },
  {
    id: "CQ-COM-007",
    surface: "comment",
    kind: "suspect",
    level: "review",
    evidence: "editorial",
    summary: "One fact lives in one place, not in both a docstring and its inline comment.",
    rationale: "Diátaxis",
    detector: {
      strategy: "relational",
      params: { relation: "docstring and attached inline comment" },
    },
    excludes: [],
    fix: "Keep the fact in one place and remove it from the other.",
    message: "This comment may repeat the attached docstring ({evidence}). {fix}",
  },
  // Docstrings — CQ-DST
  {
    id: "CQ-DST-001",
    surface: "docstring",
    kind: "suspect",
    level: "review",
    evidence: "experimental",
    summary: "A docstring must stay in step with identifiers changed beside it.",
    rationale: "arXiv:2403.00251 (outdated comment detection)",
    detector: {
      strategy: "relational",
      params: { reports: ["added identifiers", "removed identifiers"], docstringUnchanged: true },
    },
    excludes: [],
    fix: "Update the docstring to cover the changed identifiers, or remove the stale part.",
    message: "This docstring may be stale beside a code change ({evidence}). {fix}",
  },
  {
    id: "CQ-DST-002",
    surface: "docstring",
    kind: "suspect",
    level: "review",
    evidence: "guidance",
    summary: "A docstring should keep the sections sibling declarations use.",
    rationale: "Google documentation best practices",
    detector: {
      strategy: "consistency",
      params: { sections: ["params", "returns", "errors"], minSiblings: 2 },
    },
    excludes: [],
    fix: "Add the missing section, matching the sibling declarations.",
    message: "This docstring may omit a section siblings use ({evidence}). {fix}",
  },
  {
    id: "CQ-DST-003",
    surface: "docstring",
    kind: "suspect",
    level: "review",
    evidence: "editorial",
    summary: "A docstring must add contract information beyond the signature.",
    rationale: "Google technical writing and style guide",
    detector: {
      strategy: "structural",
      params: { shape: "one parameter per line", contractInformation: "absent" },
    },
    excludes: [],
    fix: "State the contract the signature cannot carry, or shorten it to that fact.",
    message: "This docstring may only restate the signature ({evidence}). {fix}",
  },
  // UI copy — CQ-UI
  {
    id: "CQ-UI-001",
    surface: "ui.copy",
    kind: "objective",
    level: "review",
    evidence: "guidance",
    summary: "User-facing copy must not name internal identifiers, states, or codes.",
    rationale: "GOV.UK writing for user interfaces",
    detector: {
      strategy: "lexical",
      params: {
        shapes: [
          "identifier-casing",
          "null-literal",
          "exception-class",
          "file-path",
          "http-status-code",
          "stack-token",
        ],
      },
    },
    excludes: ["code examples", "i18n catalogs"],
    fix: "Replace the internal name with a plain name a reader recognizes.",
    message: "This text exposes an internal name ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-UI-002",
    surface: "ui.copy",
    kind: "objective",
    level: "review",
    evidence: "guidance",
    summary: "A user-visible string must not interpolate a raw error or stack.",
    rationale: "NN/g error-message guidelines",
    detector: {
      strategy: "lexical",
      params: { shapes: ["error-interpolation", "stack-property"] },
    },
    excludes: ["code examples"],
    fix: "Map the error to a plain message with a cause and a next step.",
    message: "This string interpolates a raw error ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-UI-003",
    surface: "ui.copy",
    kind: "objective",
    level: "review",
    evidence: "guidance",
    summary: "A shipped literal must not contain an unfilled placeholder.",
    rationale: "Microsoft writing style and text UI",
    detector: {
      strategy: "lexical",
      params: { shapes: ["numbered-placeholder", "percent-placeholder", "todo-marker"] },
    },
    excludes: ["code examples"],
    fix: "Fill the placeholder or remove the literal.",
    message: "This literal still contains a placeholder ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-UI-004",
    surface: "ui.copy",
    kind: "suspect",
    level: "review",
    evidence: "guidance",
    summary: "A failure message should state a cause or a next step.",
    rationale: "NN/g error-message guidelines",
    detector: {
      strategy: "lexical",
      params: {
        phrases: ["something went wrong", "an error occurred", "unexpected error", "invalid input"],
        requiresAny: ["cause", "next-step"],
      },
    },
    excludes: [],
    fix: "Name the cause, or give the reader a concrete next step.",
    message:
      "This failure message may state neither a cause nor a next step ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-UI-005",
    surface: "ui.copy",
    kind: "preference",
    level: "off",
    evidence: "editorial",
    summary: "Labels for one action share the project's declared term.",
    rationale: "GOV.UK writing for user interfaces",
    detector: { strategy: "consistency", params: { requires: "project terminology declared" } },
    excludes: [],
    fix: "Use the declared term for this action.",
    message: "This label may use a term beside the declared one ({evidence}). {fix}",
  },
  {
    id: "CQ-UI-006",
    surface: "ui.copy",
    kind: "preference",
    level: "off",
    evidence: "editorial",
    summary: "Sibling labels share the project's declared casing.",
    rationale: "Microsoft writing style and text UI",
    detector: {
      strategy: "consistency",
      params: { requires: "project casing convention declared" },
    },
    excludes: [],
    fix: "Match the casing of the sibling labels.",
    message: "This label may use casing beside its siblings ({evidence}). {fix}",
  },
  // CLI text — CQ-CLI
  {
    id: "CQ-CLI-001",
    surface: "cli.text",
    kind: "objective",
    level: "review",
    evidence: "guidance",
    summary: "CLI help, error, and status text must not name internal identifiers.",
    rationale: "clig.dev",
    detector: {
      strategy: "lexical",
      params: {
        shapes: [
          "identifier-casing",
          "null-literal",
          "exception-class",
          "file-path",
          "http-status-code",
          "stack-token",
        ],
      },
    },
    excludes: ["code examples"],
    fix: "Replace the internal name with a plain name a user recognizes.",
    message: "This CLI text exposes an internal name ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-CLI-002",
    surface: "cli.text",
    kind: "suspect",
    level: "review",
    evidence: "guidance",
    summary: "A CLI error should state a cause or the correction to run.",
    rationale: "clig.dev",
    detector: {
      strategy: "lexical",
      params: {
        requiresAny: ["cause", "next-command"],
        causeCues: ["because", "due to", "caused by", "since"],
        nextStepCues: [
          "try",
          "use",
          "run",
          "check",
          "verify",
          "see",
          "pass",
          "visit",
          "contact",
          "retry",
          "ensure",
          "specify",
          "set",
        ],
      },
    },
    excludes: [],
    fix: "State the cause, or show the command that corrects it.",
    message: "This error may state neither a cause nor a next command ({evidence}). {fix}",
  },
  {
    id: "CQ-CLI-003",
    surface: "cli.text",
    kind: "objective",
    level: "review",
    evidence: "guidance",
    summary: "A usage block must list every flag declared in the same file.",
    rationale: "clig.dev",
    detector: {
      strategy: "structural",
      params: { scope: "flag and command names declared in the same file" },
    },
    excludes: [],
    fix: "Add the missing entry to the usage block.",
    message: "Help text appears to miss an entry for '{match}' ({evidence}). {fix}",
  },
  // Agent tool text — CQ-TOOL
  {
    id: "CQ-TOOL-001",
    surface: "agent.tool",
    kind: "objective",
    level: "review",
    evidence: "guidance",
    summary: "A tool or parameter schema needs a non-empty description.",
    rationale: "Anthropic writing tools for agents",
    detector: {
      strategy: "structural",
      params: { requires: "non-empty description in the changed schema" },
    },
    excludes: [],
    fix: "Add a description that says what the tool or parameter does.",
    message: "This schema entry has no description ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-TOOL-002",
    surface: "agent.tool",
    kind: "suspect",
    level: "review",
    evidence: "guidance",
    summary: "A description must add purpose, boundary, side effect, or input meaning.",
    rationale: "OpenAI function calling",
    detector: {
      strategy: "lexical",
      params: {
        requiresAny: ["purpose", "boundary", "side-effect", "input-semantics"],
        genericWords: [
          "the",
          "a",
          "an",
          "to",
          "for",
          "of",
          "by",
          "with",
          "from",
          "this",
          "that",
          "tool",
          "function",
          "parameter",
          "input",
          "value",
          "values",
          "data",
        ],
      },
    },
    excludes: [],
    fix: "Add the purpose, a boundary, a side effect, or what the input means.",
    message: "This description may only restate the identifier ({evidence}). {fix}",
  },
  {
    id: "CQ-TOOL-003",
    surface: "agent.tool",
    kind: "suspect",
    level: "review",
    evidence: "editorial",
    summary: "A result should use semantic names where they exist.",
    rationale: "Anthropic writing tools for agents",
    detector: { strategy: "lexical", params: { shapes: ["raw-internal-id", "status-enum"] } },
    excludes: [],
    fix: "Return the semantic name a reader can act on.",
    message: "This result may return a raw internal value ('{match}') ({evidence}). {fix}",
  },
  // Docs — CQ-DOC
  {
    id: "CQ-DOC-001",
    surface: "docs",
    kind: "objective",
    level: "review",
    evidence: "guidance",
    summary: "A changed doc must not introduce a broken relative link or path.",
    rationale: "Diátaxis",
    detector: {
      strategy: "reference",
      params: { scope: "relative links and path references in the changed doc" },
    },
    excludes: ["code examples"],
    fix: "Fix the link target or remove the reference.",
    message: "This doc reference points at a missing target ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-DOC-002",
    surface: "docs",
    kind: "suspect",
    level: "review",
    evidence: "editorial",
    summary: "One fact should have one home across project docs.",
    rationale: "Diátaxis",
    detector: {
      strategy: "relational",
      params: { method: "shingle similarity between paragraphs" },
    },
    excludes: ["code examples"],
    fix: "Keep the paragraph in one doc and link to it from the other.",
    message: "This paragraph may duplicate another doc ({evidence}). {fix}",
  },
  {
    id: "CQ-DOC-003",
    surface: "docs",
    kind: "objective",
    level: "review",
    evidence: "guidance",
    summary: "An ADR needs a status, one decision, and a monotonic number.",
    rationale: "Fowler ADR",
    detector: {
      strategy: "structural",
      params: {
        checks: ["status present", "one decision per file", "numbered filename monotonic"],
      },
    },
    excludes: [],
    fix: "Restore the missing ADR structure: status, one decision, monotonic numbering.",
    message: "This ADR appears to miss a structural element ('{match}') ({evidence}). {fix}",
  },
  {
    id: "CQ-DOC-004",
    surface: "docs",
    kind: "suspect",
    level: "review",
    evidence: "guidance",
    summary: "An accepted ADR changes through a superseding record.",
    rationale: "Fowler ADR",
    detector: { strategy: "structural", params: { scope: "body of an accepted ADR" } },
    excludes: [],
    fix: "Record the change as a superseding ADR instead of editing the accepted body.",
    message: "This edit may change an accepted ADR in place ({evidence}). {fix}",
  },
];

export const RULES_BY_ID: Record<string, RuleDescriptor> = Object.fromEntries(
  RULES.map((rule) => [rule.id, rule]),
);

export const CQ_RULE_IDS: readonly string[] = RULES.map((rule) => rule.id);
