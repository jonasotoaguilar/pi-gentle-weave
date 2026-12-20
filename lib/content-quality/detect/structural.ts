/**
 * Structural objective detector (proposal section 5, structural strategy): commented-out
 * code shape. Pure: file text arrives through the context (`hunks`), never disk I/O.
 */

import type { ContentItem } from "../extract/types.ts";
import { findingFromItem, paramStrings, snippet } from "./helpers.ts";
import type { DetectContext, Detector } from "./types.ts";

function itemsOn(ctx: DetectContext, surfaces: readonly string[]): ContentItem[] {
  return ctx.items.filter((item) => surfaces.includes(item.surface));
}

// ---------------------------------------------------------------------------
// CQ-COM-001 — commented-out code shape
// Boundary: only `comment` items are considered, so code examples inside docstrings/other surfaces) never fire. A line needs a code shape — an assignment with a
// code-like right-hand side, a call statement, or a brace block — not merely punctuation.
// ---------------------------------------------------------------------------

interface CodeShapeHit {
  line: string;
  offset: number;
  kind: string;
}

function commentedCodeHits(text: string): CodeShapeHit[] {
  const hits: CodeShapeHit[] = [];
  let offset = 0;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    const lineOffset = offset;
    offset += rawLine.length + 1;
    if (line === "") continue;
    // Strip a trailing comment marker inside the line for shape matching.
    const code = line;
    const assignment =
      /^(?:const|let|var|final|val)\s+[A-Za-z_$][\w$]*\s*[-+*/%]?=(?!=)\s*\S/.exec(code) ??
      /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])*\s*[-+*/%]=(?!=)\s*(?:["'`\d({[]|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*(?:\(|=))/.exec(
        code,
      ) ??
      /^[a-z_][\w]*\s*[-+*/%]=(?!=)\s*\S+/.exec(code);
    if (assignment !== null && !/^[A-Z][a-z]+(?:\s+[a-z]+)+\s*=/.test(code)) {
      // Prose like "value = 1 second" in a comment is ambiguous; require code punctuation
      // (string/number/call/brace RHS or a semicolon) beyond a bare word.
      const rhs = code.slice(code.indexOf("=") + 1);
      if (/["'`([{;]/.test(rhs) || /\b\d+\s*;/.test(rhs) || /[A-Za-z_$][\w$]*\s*\(/.test(rhs)) {
        hits.push({ line, offset: lineOffset, kind: "assignment" });
        continue;
      }
      if (/^(?:const|let|var|final|val)\s/.test(code)) {
        hits.push({ line, offset: lineOffset, kind: "assignment" });
        continue;
      }
      continue;
    }
    const call = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\((?:[^()]|\([^()]*\))*\)\s*;?$/.exec(
      code,
    );
    if (call !== null && !/^(?:Return|Returns|Use|Note|See|The|This|That|If|When)\b/.test(code)) {
      hits.push({ line, offset: lineOffset, kind: "call statement" });
      continue;
    }
    if (
      /\{[^}]*\}/.test(code) ||
      /(?:[A-Za-z_$][\w$]*\s*)\{\s*$/.test(code) ||
      /^\}\s*;?$/.test(code)
    ) {
      const hasCodeWord = /[A-Za-z_$][\w$]*\s*(?:\(|=|\{)/.test(code) || /^\}/.test(code);
      if (hasCodeWord) hits.push({ line, offset: lineOffset, kind: "brace block" });
    }
  }
  return hits;
}

export const com001Detector: Detector = {
  ruleId: "CQ-COM-001",
  detect(ctx) {
    const shapes = paramStrings("CQ-COM-001", "shapes");
    const findings: ReturnType<typeof findingFromItem>[] = [];
    for (const item of itemsOn(ctx, ["comment"])) {
      for (const hit of commentedCodeHits(item.text)) {
        if (hit.kind === "assignment" && shapes.length > 0 && !shapes.includes("assignment"))
          continue;
        if (hit.kind === "call statement" && shapes.length > 0 && !shapes.includes("call"))
          continue;
        if (hit.kind === "brace block" && shapes.length > 0 && !shapes.includes("block-braces"))
          continue;
        findings.push(
          findingFromItem(
            "CQ-COM-001",
            item,
            snippet(hit.line),
            `commented-out code shape: ${hit.kind}`,
            hit.offset,
          ),
        );
      }
    }
    return findings;
  },
};
