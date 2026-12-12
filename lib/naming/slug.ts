/**
 * Slugs, provisional names and branch sanitizing (PRD 4.3).
 * Pure string work: no filesystem or Git access, and no LLM involvement.
 */

import { NamingError } from "./errors.ts";

const MAX_SLUG_LENGTH = 40;
const DEFAULT_SLUG = "workspace";
const UNSAFE_SEGMENT = /[/\\]/;
const BRANCH_SAFE = /[^A-Za-z0-9._/-]+/g;

export { NamingError };

/** Lowercase ASCII slug, at most 40 characters, never starting or ending with "-". */
export function slugify(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, "");
}

/** Deterministic collision resolution: base, base-2, base-3, ... Empty bases use "workspace". */
export function uniqueSlug(base: string, taken: Iterable<string>): string {
  const takenSlugs = taken instanceof Set ? taken : new Set(taken);
  const root = base === "" ? DEFAULT_SLUG : base;
  if (!takenSlugs.has(root)) return root;

  let suffix = 2;
  while (takenSlugs.has(`${root}-${suffix}`)) suffix += 1;
  return `${root}-${suffix}`;
}

/** `workspace-<short-id>`. */
export function provisionalName(shortId: string): string {
  return `${DEFAULT_SLUG}-${requireSegment(shortId, "short id")}`;
}

/** `<prefix><short-id>`, sanitized as a Git branch name. */
export function provisionalBranch(prefix: string, shortId: string): string {
  return sanitizeBranchName(`${prefix}${requireSegment(shortId, "short id")}`);
}

/**
 * Makes a Git-ref-safe branch name. Characters Git rejects become "-", ".." sequences are
 * removed (never traversal), duplicate separators collapse, and edge separators are dropped.
 */
export function sanitizeBranchName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "") throw new NamingError("Invalid branch name: empty");

  const sanitized = trimmed
    .replace(BRANCH_SAFE, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/-{2,}/g, "-")
    .replace(/^[-/.]+/, "")
    .replace(/[-/.]+$/, "");

  if (sanitized === "") throw new NamingError(`Invalid branch name: "${name}"`);
  return sanitized;
}

/** Validates a single path segment (no separators, no traversal, no control characters). */
export function requireSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    trimmed === "" ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    UNSAFE_SEGMENT.test(trimmed) ||
    hasControlCharacter(trimmed)
  ) {
    throw new NamingError(`Invalid ${label}: "${value}"`);
  }
  return trimmed;
}

/** True when the value contains an ASCII control character. */
export function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
