/** Canonical ODD path identity (PRD 4.3: store repository-relative identity, reject traversal). */

export class OddPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OddPathError";
  }
}

/**
 * Normalizes a repository-relative ODD path and rejects absolute paths, traversal and
 * empty identities. The returned value is the stable key stored in the registry.
 */
export function canonicalOddPath(repoRelative: string): string {
  if (typeof repoRelative !== "string" || repoRelative.trim() === "") {
    throw new OddPathError("Invalid ODD path: empty");
  }

  const raw = repoRelative.trim().replaceAll("\\", "/");
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    throw new OddPathError(`Invalid ODD path: absolute paths are not allowed: "${repoRelative}"`);
  }

  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      throw new OddPathError(`Invalid ODD path: traversal is not allowed: "${repoRelative}"`);
    }
    segments.push(segment);
  }

  if (segments.length === 0) {
    throw new OddPathError(`Invalid ODD path: "${repoRelative}"`);
  }

  return segments.join("/");
}

/** True for canonical `odd/tasks/*.md` paths only (no nested directories, no traversal). */
export function isOddTaskPath(path: string): boolean {
  let canonical: string;
  try {
    canonical = canonicalOddPath(path);
  } catch {
    return false;
  }
  return /^odd\/tasks\/[^/]+\.md$/.test(canonical);
}
