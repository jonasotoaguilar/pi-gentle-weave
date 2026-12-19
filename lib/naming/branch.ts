/**
 * Conventional branch names for ODD workspaces.
 *
 * The workspace keeps its ODD slug as display name/path; only the branch is prefixed with a
 * Conventional Commit type: `type/slug`. The type is inferred deterministically from the ODD
 * identity being written (explicit title, first markdown heading, then the file stem/slug),
 * never from the body prose; `feat` is the default.
 */

import { slugify } from "./slug.ts";

/** Branch types allowed by the branch naming convention (`type/slug`). */
export const CONVENTIONAL_BRANCH_TYPES = [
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

export type ConventionalBranchType = (typeof CONVENTIONAL_BRANCH_TYPES)[number];

export interface OddBranchTypeInput {
  /** Workspace/ODD slug (already slugified), used as the branch suffix. */
  slug?: string | null;
  /** Explicit ODD title when the caller parsed it. */
  title?: string | null;
  /** ODD markdown being written; only its first heading is inspected. */
  markdown?: string | null;
  /** Repository-relative ODD path; the file stem is the last fallback signal. */
  path?: string | null;
}

const EXPLICIT_PREFIX = new RegExp(
  `^(${CONVENTIONAL_BRANCH_TYPES.join("|")})(\\([a-z0-9._-]+\\))?!?:\\s+`,
  "i",
);

const KEYWORD_RULES: readonly (readonly [ConventionalBranchType, RegExp])[] = [
  ["revert", /\b(revert|reverts|reverted|rollback)\b/],
  [
    "fix",
    /\b(fix|fixes|fixed|fixing|bug|bugs|defect|defects|regression|regressions|hotfix|broken|crash|crashes|arreglar|arreglo|arregla|corregir|corrige|correccion|falla|fallas|fallo|fallos|defecto|defectos|error|errores)\b/,
  ],
  [
    "perf",
    /\b(perf|performance|rendimiento|optimizacion|optimizar|optimize|optimise|optimizes|optimised|optimized)\b/,
  ],
  ["refactor", /\b(refactor|refactors|refactoring|reestructurar|reestructuracion)\b/],
  ["docs", /\b(doc|docs|documentation|documentacion|readme|guide|guides|guia|guias)\b/],
  ["test", /\b(test|tests|testing|coverage|cobertura|pruebas)\b/],
  ["ci", /\b(ci|workflow|workflows|pipeline|pipelines)\b/],
  ["build", /\b(build|builds|deps|dependency|dependencies|dependencia|dependencias|bundle)\b/],
  ["style", /\b(style|styles|format|formatting|lint|estilo|formato)\b/],
  ["chore", /\b(chore|chores|maintenance|mantenimiento|cleanup|limpieza)\b/],
];

/** Fold text for keyword matching: accents stripped, lowercase, separators to spaces. */
function foldHeadline(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[-_/.:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function firstMarkdownHeading(markdown: string): string | null {
  for (const line of markdown.split("\n")) {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match?.[1]) return match[1];
  }
  return null;
}

function fileStem(path: string | null | undefined): string | null {
  if (path === null || path === undefined) return null;
  const file = path.split("/").pop() ?? "";
  const stem = file.replace(/\.md$/i, "").trim();
  return stem === "" ? null : stem;
}

function typeFromCandidate(text: string): ConventionalBranchType | null {
  const explicit = EXPLICIT_PREFIX.exec(text.trim());
  if (explicit?.[1]) {
    const type = explicit[1].toLowerCase() as ConventionalBranchType;
    if ((CONVENTIONAL_BRANCH_TYPES as readonly string[]).includes(type)) return type;
  }
  const folded = foldHeadline(text);
  for (const [type, pattern] of KEYWORD_RULES) {
    if (pattern.test(folded)) return type;
  }
  return null;
}

/**
 * Infer the conventional branch type for an ODD. Signals are checked in order: explicit
 * title, first markdown heading, then file stem/slug; the first signal that names a type
 * (explicit `type:` prefix or keyword) wins. Falls back to `feat`.
 */
export function inferOddBranchType(input: OddBranchTypeInput): ConventionalBranchType {
  const title = input.title?.trim() ?? "";
  const heading = input.markdown ? (firstMarkdownHeading(input.markdown) ?? "") : "";
  const stem = fileStem(input.path) ?? "";
  const slug = input.slug?.trim() ?? "";
  const candidates = [title, heading, stem, slug].filter((candidate) => candidate.length > 0);
  for (const candidate of candidates) {
    const type = typeFromCandidate(candidate);
    if (type !== null) return type;
  }
  return "feat";
}

/**
 * Conventional branch name for an ODD workspace: `type/slug`, keeping the ODD slug as the
 * suffix. The slug is normalized with `slugify` when needed so the result is branch-safe.
 */
export function oddBranchName(slug: string, input: OddBranchTypeInput = {}): string {
  const type = inferOddBranchType({ ...input, slug });
  const tail = slug.trim() === "" ? "workspace" : slugify(slug) || "workspace";
  return `${type}/${tail}`;
}
