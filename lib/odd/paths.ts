/** Canonical ODD path identity: store repository-relative identity and reject traversal. */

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

/** Repository-relative directory holding every ODD task document. */
export const ODD_TASKS_DIR = "odd/tasks";

/** The segments of {@link ODD_TASKS_DIR}, for `path.join(...)` callers. */
export const ODD_TASKS_SEGMENTS: readonly string[] = ["odd", "tasks"];

/** Canonical repository-relative path of the ODD document stored as `file` in the tasks directory. */
export function oddTaskFilePath(file: string): string {
  return `${ODD_TASKS_DIR}/${file}`;
}

/** Canonical repository-relative path of the ODD named `name` (without the `.md` suffix). */
export function oddTaskPathForName(name: string): string {
  return oddTaskFilePath(`${name}.md`);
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
