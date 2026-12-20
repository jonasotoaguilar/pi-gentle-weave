/**
 * Markdown/doc structure extraction (proposal section 4.2): headings, relative links,
 * ADR structural fields, paragraphs, and a genre hint. Pure: link existence is decided
 * by an `exists(path)` callback supplied by the caller, never by disk I/O here.
 * Code fences are excluded from paragraphs and links (they are examples, not prose).
 */

export type DocGenre = "adr" | "reference" | "how-to" | "tutorial" | "explanation" | "unknown";

export interface DocHeading {
  level: number;
  text: string;
  line: number;
}

export interface DocLink {
  text: string;
  target: string;
  line: number;
  exists: boolean;
  external: boolean;
}

export interface DocParagraph {
  text: string;
  startLine: number;
  endLine: number;
}

export interface AdrFields {
  hasStatusField: boolean;
  status?: string;
  decisionHeadingCount: number;
  numberedFilename: boolean;
}

export interface MarkdownStructure {
  headings: DocHeading[];
  links: DocLink[];
  paragraphs: DocParagraph[];
  genre: DocGenre;
  adr?: AdrFields;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function dirname(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return slash < 0 ? "" : path.slice(0, slash).replace(/\\/g, "/");
}

/** Lexically resolve a link target against the doc's directory (no filesystem access). */
function resolveTarget(docPath: string, target: string): string {
  const clean = target.split("#")[0]?.split("?")[0] ?? target;
  const dir = dirname(docPath);
  const joined = dir === "" ? clean : `${dir}/${clean}`;
  const parts: string[] = [];
  for (const part of joined.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function isExternalTarget(target: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target);
}

function genreFor(path: string, headings: DocHeading[]): DocGenre {
  const segments = path.toLowerCase().split(/[\\/]/);
  const base = basename(path).toLowerCase();
  if (segments.some((s) => s === "adr" || s === "adrs") || /^\d{3,4}[-_]/.test(base)) return "adr";
  if (segments.some((s) => s.includes("reference"))) return "reference";
  if (segments.some((s) => s.includes("how-to") || s.includes("howto"))) return "how-to";
  if (segments.some((s) => s.includes("tutorial"))) return "tutorial";
  if (segments.some((s) => s.includes("explanation"))) return "explanation";
  const firstHeading = headings[0]?.text.toLowerCase() ?? "";
  if (/\badr\b|architecture decision/.test(firstHeading)) return "adr";
  if (firstHeading.includes("reference")) return "reference";
  if (firstHeading.includes("how to") || firstHeading.includes("how-to")) return "how-to";
  if (firstHeading.includes("tutorial")) return "tutorial";
  if (firstHeading.includes("explanation")) return "explanation";
  return "unknown";
}

function adrFieldsFor(path: string, headings: DocHeading[], lines: string[]): AdrFields {
  let status: string | undefined;
  for (const line of lines) {
    const match = line.match(/^\s*(?:\*\*)?status(?:\*\*)?\s*[:-]\s*(.+?)\s*(?:\*\*)?\s*$/i);
    if (match?.[1] !== undefined && match[1].trim() !== "") {
      status = match[1].trim();
      break;
    }
  }
  return {
    hasStatusField: status !== undefined,
    ...(status !== undefined ? { status } : {}),
    decisionHeadingCount: headings.filter((h) => /\bdecision\b/i.test(h.text)).length,
    numberedFilename: /^\d{3,}/.test(basename(path)),
  };
}

/**
 * Parse Markdown structure. `exists` receives the lexically resolved target path for
 * relative links; external and pure-anchor links report `exists: true`.
 */
export function parseMarkdown(
  path: string,
  text: string,
  exists: (resolvedPath: string) => boolean,
): MarkdownStructure {
  const lines = text.split("\n");
  const headings: DocHeading[] = [];
  const links: DocLink[] = [];
  const paragraphs: DocParagraph[] = [];

  let inFence = false;
  let fenceMarker = "";
  let inFrontMatter = lines[0]?.trim() === "---";
  let paragraphLines: { text: string; line: number }[] = [];

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) return;
    const joined = paragraphLines
      .map((entry) => entry.text)
      .join("\n")
      .trim();
    if (joined !== "") {
      paragraphs.push({
        text: joined,
        startLine: paragraphLines[0]?.line ?? 1,
        endLine: paragraphLines[paragraphLines.length - 1]?.line ?? 1,
      });
    }
    paragraphLines = [];
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const lineNumber = idx + 1;

    if (inFrontMatter) {
      if (idx > 0 && line.trim() === "---") inFrontMatter = false;
      continue;
    }

    const fenceMatch = line.trimStart().match(/^(```+|~~~+)/);
    if (fenceMatch !== null) {
      const marker = (fenceMatch[1] ?? "").slice(0, 3);
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
      }
      flushParagraph();
      continue;
    }
    if (inFence) continue;

    const headingMatch = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (headingMatch !== null) {
      flushParagraph();
      headings.push({
        level: (headingMatch[1] ?? "#").length,
        text: headingMatch[2] ?? "",
        line: lineNumber,
      });
      continue;
    }

    for (const match of line.matchAll(/\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g)) {
      const target = match[2] ?? "";
      if (target === "") continue;
      const external = isExternalTarget(target) || target.startsWith("#");
      links.push({
        text: match[1] ?? "",
        target,
        line: lineNumber,
        exists: external ? true : exists(resolveTarget(path, target)),
        external,
      });
    }

    if (line.trim() === "") {
      flushParagraph();
      continue;
    }
    paragraphLines.push({ text: line, line: lineNumber });
  }
  flushParagraph();

  const genre = genreFor(path, headings);
  const isAdrPath =
    genre === "adr" ||
    path
      .toLowerCase()
      .split(/[\\/]/)
      .some((s) => s === "adr" || s === "adrs") ||
    /^\d{3,4}[-_]/.test(basename(path));
  return {
    headings,
    links,
    paragraphs,
    genre,
    ...(isAdrPath ? { adr: adrFieldsFor(path, headings, lines) } : {}),
  };
}
