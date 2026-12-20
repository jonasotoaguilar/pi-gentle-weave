/**
 * Reference detector (proposal section 5, reference strategy): CQ-DOC-001 — relative
 * Markdown links and backticked path references in changed docs whose resolved target does
 * not exist. Link extraction and relative resolution come from `extract/docs.ts`
 * (`parseMarkdown` resolves targets against the doc's directory and hands the resolved path
 * to the `fileExists` callback from the context). External URLs, mailto/scheme targets,
 * anchor-only links, and template placeholders are skipped.
 */

import { parseMarkdown } from "../extract/docs.ts";
import type { ContentItem } from "../extract/types.ts";
import { snippet } from "./helpers.ts";
import type { DetectContext, Detector, Finding } from "./types.ts";

function isPlaceholderTarget(target: string): boolean {
  return /[{}$<>]/.test(target) || /^%[sdfv]/.test(target);
}

function resolveAgainst(docPath: string, target: string): string {
  const clean = target.split("#")[0]?.split("?")[0] ?? target;
  const slash = Math.max(docPath.lastIndexOf("/"), docPath.lastIndexOf("\\"));
  const dir = slash < 0 ? "" : docPath.slice(0, slash).replace(/\\/g, "/");
  const joined = dir === "" ? clean : `${dir}/${clean}`;
  const parts: string[] = [];
  for (const part of joined.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function docsTextFor(ctx: DetectContext, file: string, items: ContentItem[]): string {
  for (const hunk of ctx.hunks) {
    if (hunk.file !== file) continue;
    const text = hunk.newText ?? hunk.added;
    if (text !== "") return text;
  }
  if (ctx.readFile !== undefined) {
    const read = ctx.readFile(file);
    if (read !== null && read !== "") return read;
  }
  return items.map((item) => item.text).join("\n");
}

const BACKTICK_PATH = /`([^`\n]+)`/g;
const PATH_LIKE = /^(?:[\w.-]+\/)+[\w.-]+$/;

export const doc001Detector: Detector = {
  ruleId: "CQ-DOC-001",
  detect(ctx) {
    const findings: Finding[] = [];
    const docsByFile = new Map<string, ContentItem[]>();
    for (const item of ctx.items) {
      if (item.surface !== "docs") continue;
      const list = docsByFile.get(item.location.file) ?? [];
      list.push(item);
      docsByFile.set(item.location.file, list);
    }
    for (const [file, items] of docsByFile) {
      const text = docsTextFor(ctx, file, items);
      const structure = parseMarkdown(file, text, (resolved) => ctx.fileExists(resolved));
      const pushFinding = (line: number, target: string, evidence: string): void => {
        findings.push({
          ruleId: "CQ-DOC-001",
          surface: "docs",
          file,
          startLine: line,
          endLine: line,
          match: snippet(target),
          evidence,
          itemId: `${file}:${line}:docs`,
        });
      };
      for (const link of structure.links) {
        if (link.external || link.exists) continue;
        if (isPlaceholderTarget(link.target)) continue;
        const resolved = resolveAgainst(file, link.target);
        pushFinding(
          link.line,
          link.target,
          `link target "${snippet(link.target, 40)}" resolves to missing "${resolved}"`,
        );
      }
      // Backticked path references (`docs/guide.md`) that are not Markdown links.
      const lines = text.split("\n");
      lines.forEach((lineText, index) => {
        for (const match of lineText.matchAll(BACKTICK_PATH)) {
          const candidate = (match[1] ?? "").trim();
          if (!PATH_LIKE.test(candidate)) continue;
          if (/^(?:https?:\/\/|mailto:)/i.test(candidate) || isPlaceholderTarget(candidate))
            continue;
          if (
            structure.links.some((link) => link.target === candidate && link.line === index + 1)
          ) {
            continue;
          }
          const resolved = resolveAgainst(file, candidate);
          if (!ctx.fileExists(resolved)) {
            pushFinding(
              index + 1,
              candidate,
              `path reference "${snippet(candidate, 40)}" resolves to missing "${resolved}"`,
            );
          }
        }
      });
    }
    return findings;
  },
};
