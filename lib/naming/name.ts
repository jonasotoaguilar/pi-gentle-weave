/**
 * Workspace naming precedence (PRD 4.3).
 *
 * Manual names always win and are never replaced automatically. New workspaces are named
 * at creation (manually or from their ODD) and never renamed automatically afterwards. The
 * one exception is a legacy row recorded with `namingSource: "provisional"` by an older
 * build: it stays readable, and its first ODD binding names it from that ODD exactly once.
 */

import { NamingError } from "./errors.ts";
import { hasControlCharacter, slugify } from "./slug.ts";

/** `"provisional"` is legacy-only: no producer writes it any more, but old rows carry it. */
export type NamingSource = "provisional" | "manual" | "odd";

export interface OddIdentity {
  /** Repository-relative ODD path. */
  path: string;
  title?: string | null;
}

export interface CurrentWorkspaceName {
  displayName: string;
  namingSource: NamingSource;
}

export interface ResolveWorkspaceNameInput {
  manualName?: string | null;
  odd?: OddIdentity | null;
  current?: CurrentWorkspaceName | null;
}

export interface ResolvedWorkspaceName {
  name: string;
  source: NamingSource;
  changed: boolean;
}

const UNSAFE_NAME = /[/\\]/;

export function resolveWorkspaceName(input: ResolveWorkspaceNameInput): ResolvedWorkspaceName {
  const current = input.current ?? null;

  if (input.manualName != null) {
    const name = requireManualName(input.manualName);
    return { name, source: "manual", changed: current?.displayName !== name };
  }

  if (current !== null && current.namingSource === "manual") {
    return { name: current.displayName, source: "manual", changed: false };
  }

  const odd = input.odd ?? null;
  if (odd !== null && (current === null || current.namingSource === "provisional")) {
    const slug = oddIdentitySlug(odd);
    if (slug !== "") {
      return { name: slug, source: "odd", changed: current?.displayName !== slug };
    }
    if (current !== null) {
      return { name: current.displayName, source: current.namingSource, changed: false };
    }
  }

  if (current !== null) {
    return { name: current.displayName, source: current.namingSource, changed: false };
  }

  throw new NamingError("Workspace name unavailable: no manual name, ODD identity or current name");
}

function oddIdentitySlug(odd: OddIdentity): string {
  const title = odd.title?.trim() ?? "";
  if (title !== "") return slugify(title);

  const file = odd.path.split("/").pop() ?? "";
  return slugify(file.replace(/\.md$/i, ""));
}

function requireManualName(input: string): string {
  const name = input.trim();
  if (
    name === "" ||
    name === "." ||
    name === ".." ||
    name.includes("..") ||
    UNSAFE_NAME.test(name) ||
    hasControlCharacter(name)
  ) {
    throw new NamingError(`Invalid workspace name: "${input}"`);
  }
  return name;
}
