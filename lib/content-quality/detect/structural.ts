/**
 * Structural objective detectors (proposal section 5, structural strategy): commented-out
 * code shape, CLI help completeness against flags declared in the same file, tool/parameter
 * schema literals missing a `description`, and ADR structure. All pure: file text arrives
 * through the context (`hunks`, `readFile`), never disk I/O.
 */

import { parseMarkdown } from "../extract/docs.ts";
import type { ContentItem } from "../extract/types.ts";
import { findingFromItem, paramStrings, snippet } from "./helpers.ts";
import type { DetectContext, Detector, Finding } from "./types.ts";

function itemsOn(ctx: DetectContext, surfaces: readonly string[]): ContentItem[] {
  return ctx.items.filter((item) => surfaces.includes(item.surface));
}

function hunkTextFor(ctx: DetectContext, file: string): string | null {
  for (const hunk of ctx.hunks) {
    if (hunk.file !== file) continue;
    const text = hunk.newText ?? hunk.added;
    if (text !== "") return text;
  }
  return null;
}

function fileTextFor(ctx: DetectContext, file: string): string | null {
  const fromHunk = hunkTextFor(ctx, file);
  if (fromHunk !== null) return fromHunk;
  if (ctx.readFile !== undefined) return ctx.readFile(file);
  return null;
}

function finding(
  ruleId: string,
  surface: Finding["surface"],
  file: string,
  startLine: number,
  match: string,
  evidence: string,
  itemId?: string,
): Finding {
  return {
    ruleId,
    surface,
    file,
    startLine,
    endLine: startLine,
    match: match.trim() === "" ? "…" : snippet(match),
    evidence: evidence.trim() === "" ? "matched text" : evidence,
    ...(itemId !== undefined ? { itemId } : {}),
  };
}

function lineOfOffset(text: string, offset: number): number {
  return text.slice(0, Math.max(0, offset)).split("\n").length;
}

// ---------------------------------------------------------------------------
// CQ-COM-001 — commented-out code shape
// Boundary: only `comment` items are considered, so code examples inside docstrings/docs
// (a different surface) never fire. A line needs a code shape — an assignment with a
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

// ---------------------------------------------------------------------------
// CQ-CLI-003 — help/usage block misses a flag/command declared in the same file
// Declared flags/commands are derived from the changed file text (`readFile`, falling back
// to hunk text) outside the help item's own lines, so the help text cannot declare itself
// complete. When no file text is available the detector abstains.
// ---------------------------------------------------------------------------

const FLAG_DECLARATION =
  /\b(?:option|add_argument|addOption|argument|flag|defineFlag)\s*\(\s*["'](--[A-Za-z][\w-]*)["']/g;
const FLAG_IN_CODE = /["'](--[A-Za-z][\w-]*)["']/g;
const COMMAND_DECLARATION =
  /\b(?:command|add_parser|addCommand|subcommand)\s*\(\s*["']([A-Za-z][\w-]*)["']/g;

export const cli003Detector: Detector = {
  ruleId: "CQ-CLI-003",
  detect(ctx) {
    const findings: Finding[] = [];
    const helpItems = itemsOn(ctx, ["cli.text"]).filter(
      (item) => item.subtype === "help" || item.context.anchorKind === "help",
    );
    for (const item of helpItems) {
      const fileText = ctx.readFile?.(item.location.file) ?? hunkTextFor(ctx, item.location.file);
      if (fileText === null || fileText === "") continue;
      const declared = new Map<string, number>();
      const lines = fileText.split("\n");
      lines.forEach((lineText, index) => {
        const lineNumber = index + 1;
        if (lineNumber >= item.location.startLine && lineNumber <= item.location.endLine) return;
        for (const match of lineText.matchAll(FLAG_DECLARATION)) {
          if (match[1] !== undefined && !declared.has(match[1])) declared.set(match[1], lineNumber);
        }
        for (const match of lineText.matchAll(COMMAND_DECLARATION)) {
          if (match[1]?.startsWith("--") && !declared.has(match[1])) {
            declared.set(match[1], lineNumber);
          }
        }
        // Object-literal schema style: `{ name: "--output", … }` / `{ flag: "--verbose" }`.
        if (/\b(?:name|flag|option)\s*:\s*["']--/.test(lineText)) {
          for (const match of lineText.matchAll(FLAG_IN_CODE)) {
            if (match[1] !== undefined && !declared.has(match[1]))
              declared.set(match[1], lineNumber);
          }
        }
      });
      for (const [name, declaredLine] of declared) {
        if (item.text.includes(name)) continue;
        findings.push(
          finding(
            "CQ-CLI-003",
            item.surface,
            item.location.file,
            item.location.startLine,
            name,
            `flag "${name}" declared at line ${declaredLine} but missing from the help text`,
            `${item.location.file}:${item.location.startLine}:${item.surface}`,
          ),
        );
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-TOOL-001 — tool/parameter schema literal with no (or empty) description
// Anchor heuristic: an object literal is a tool schema when it has a `name` plus a schema
// key (`parameters`/`inputSchema`/`input_schema`/`properties`), or when it is a parameter
// object under a `properties` map (or a `parameters` array/map). A `description` whose value
// is not a literal string (a variable) counts as present: its emptiness is not decidable.
// ---------------------------------------------------------------------------

interface BlockInfo {
  start: number;
  end: number; // exclusive, index of matching close + 1
  /** Direct key → value text (trimmed), for keys at this block's own depth. */
  keys: Map<string, string>;
  /** Key → offset of the value start. */
  valueOffsets: Map<string, number>;
}

function scanBlocks(text: string): BlockInfo[] {
  const blocks: BlockInfo[] = [];
  const stack: { start: number; braceIndex: number }[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "{") stack.push({ start: i, braceIndex: blocks.length });
    if (ch === "}") {
      const open = stack.pop();
      if (open !== undefined) {
        blocks.push({ start: open.start, end: i + 1, keys: new Map(), valueOffsets: new Map() });
      }
    }
    i++;
  }
  // blocks are in close order; assign keys by re-scanning each block body at its own depth.
  for (const block of blocks) {
    parseDirectKeys(text, block);
  }
  blocks.sort((a, b) => a.start - b.start);
  return blocks;
}

function parseDirectKeys(text: string, block: BlockInfo): void {
  let depth = 0;
  let i = block.start + 1;
  const end = block.end - 1;
  while (i < end) {
    const ch = text[i] ?? "";
    if (ch === '"' || ch === "'" || ch === "`") {
      // Possible quoted key.
      const quote = ch;
      let j = i + 1;
      while (j < end && text[j] !== quote) {
        if (text[j] === "\\") j++;
        j++;
      }
      if (depth === 0) {
        let k = j + 1;
        while (k < end && /\s/.test(text[k] ?? "")) k++;
        if (text[k] === ":") {
          const key = text.slice(i + 1, j);
          const valueStart = skipSpaces(text, k + 1, end);
          const valueEnd = valueExtent(text, valueStart, end);
          block.keys.set(key, text.slice(valueStart, valueEnd).trim());
          block.valueOffsets.set(key, valueStart);
          i = valueEnd;
          continue;
        }
      }
      i = j + 1;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    else if (depth === 0 && /[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < end && /[\w$-]/.test(text[j] ?? "")) j++;
      let k = j;
      while (k < end && /\s/.test(text[k] ?? "")) k++;
      if (text[k] === ":") {
        const key = text.slice(i, j);
        const valueStart = skipSpaces(text, k + 1, end);
        const valueEnd = valueExtent(text, valueStart, end);
        if (!block.keys.has(key)) {
          block.keys.set(key, text.slice(valueStart, valueEnd).trim());
          block.valueOffsets.set(key, valueStart);
        }
        i = valueEnd;
        continue;
      }
      i = j;
      continue;
    }
    i++;
  }
}

function skipSpaces(text: string, from: number, end: number): number {
  let i = from;
  while (i < end && /\s/.test(text[i] ?? "")) i++;
  return i;
}

/** Extent of a value: up to the next top-level comma or the block end. */
function valueExtent(text: string, start: number, end: number): number {
  let depth = 0;
  let i = start;
  while (i < end) {
    const ch = text[i] ?? "";
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      while (i < end && text[i] !== quote) {
        if (text[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") {
      if (depth === 0) return i;
      depth--;
    } else if (ch === "," && depth === 0) return i;
    i++;
  }
  return i;
}

function stringLiteralValue(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^"((?:[^"\\]|\\.)*)"$/.exec(trimmed) ?? /^'((?:[^'\\]|\\.)*)'$/.exec(trimmed);
  if (match !== null) return match[1] ?? "";
  if (/^`[^`]*`$/.test(trimmed)) return trimmed.slice(1, -1);
  return null;
}

function descriptionState(block: BlockInfo): "missing" | "empty" | "present" {
  if (!block.keys.has("description")) return "missing";
  const value = stringLiteralValue(block.keys.get("description") ?? "");
  if (value === null) return "present"; // variable/expression: not decidable from the literal
  return value.trim() === "" ? "empty" : "present";
}

function parentBlockOf(blocks: BlockInfo[], target: BlockInfo): BlockInfo | null {
  let best: BlockInfo | null = null;
  for (const block of blocks) {
    if (block === target) continue;
    if (block.start < target.start && block.end >= target.end) {
      if (best === null || block.end - block.start < best.end - best.start) best = block;
    }
  }
  return best;
}

function keyOfChild(parent: BlockInfo, child: BlockInfo): string | null {
  for (const [key, offset] of parent.valueOffsets) {
    if (offset <= child.start && child.start < offset + 2000) {
      // The child's value extent must start at the child's own brace.
      if (offset === child.start) return key;
    }
  }
  return null;
}

export const tool001Detector: Detector = {
  ruleId: "CQ-TOOL-001",
  detect(ctx) {
    const findings: Finding[] = [];
    const seen = new Set<string>();
    const push = (
      file: string,
      text: string,
      offset: number,
      path: string,
      state: string,
      itemId?: string,
    ): void => {
      const line = lineOfOffset(text, offset);
      const key = `${file}:${line}:${path}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push(
        finding(
          "CQ-TOOL-001",
          "agent.tool",
          file,
          line,
          path,
          `schema entry at ${path} has ${state === "empty" ? "an empty" : "no"} description`,
          itemId,
        ),
      );
    };
    const files = new Set<string>([
      ...ctx.hunks.map((hunk) => hunk.file),
      ...ctx.items
        .filter((item) => item.surface === "agent.tool")
        .map((item) => item.location.file),
    ]);
    for (const file of files) {
      const text = fileTextFor(ctx, file);
      if (text === null || text === "") continue;
      const blocks = scanBlocks(text);
      for (const block of blocks) {
        const keys = block.keys;
        // (a) Tool schema: name + a schema-bearing key.
        const schemaKeys = ["parameters", "inputSchema", "input_schema", "schema", "properties"];
        const hasName = keys.has("name");
        const hasSchemaKey = schemaKeys.some((key) => keys.has(key));
        if (hasName && hasSchemaKey) {
          const state = descriptionState(block);
          if (state !== "present") {
            const nameValue = stringLiteralValue(keys.get("name") ?? "") ?? "tool";
            const nameOffset = block.valueOffsets.get("name") ?? block.start;
            push(file, text, nameOffset, `${nameValue}.description`, state);
          }
          continue;
        }
        // (b) Parameter objects under a `properties` map: this block's parent is the
        // properties map, and the map itself is the value of a `properties` key.
        const parent = parentBlockOf(blocks, block);
        if (parent !== null) {
          const grandparent = parentBlockOf(blocks, parent);
          const paramName = keyOfChild(parent, block);
          if (
            grandparent !== null &&
            paramName !== null &&
            keyOfChild(grandparent, parent) === "properties"
          ) {
            const state = descriptionState(block);
            if (state !== "present") {
              const offset = parent.valueOffsets.get(paramName) ?? block.start;
              push(file, text, offset, `parameters.${paramName}.description`, state);
            }
            continue;
          }
        }
        // (c) Parameter objects in a `parameters` array: [{ name: "query", … }]
        if (hasName && keys.has("type") && parent !== null) {
          const parentKey = keyOfChild(parent, block);
          // `parent` here is the smallest enclosing block; an array has no block, so the
          // enclosing block is the object holding the array — check its parameters value.
          void parentKey;
          const holder = blocks.find(
            (candidate) =>
              candidate.keys.has("parameters") &&
              (candidate.valueOffsets.get("parameters") ?? Number.POSITIVE_INFINITY) <
                block.start &&
              candidate.end > block.end,
          );
          if (holder !== undefined) {
            const paramValue = stringLiteralValue(keys.get("name") ?? "");
            if (paramValue !== null) {
              const state = descriptionState(block);
              if (state !== "present") {
                push(
                  file,
                  text,
                  block.valueOffsets.get("name") ?? block.start,
                  `parameters.${paramValue}.description`,
                  state,
                );
              }
            }
          }
        }
      }
    }
    return findings;
  },
};

// ---------------------------------------------------------------------------
// CQ-DOC-003 — ADR structure: status field, decision heading, numbered filename
// ---------------------------------------------------------------------------

export const doc003Detector: Detector = {
  ruleId: "CQ-DOC-003",
  detect(ctx) {
    const findings: Finding[] = [];
    const docsByFile = new Map<string, ContentItem[]>();
    for (const item of itemsOn(ctx, ["docs"])) {
      const list = docsByFile.get(item.location.file) ?? [];
      list.push(item);
      docsByFile.set(item.location.file, list);
    }
    for (const [file, items] of docsByFile) {
      const isAdrItem = items.some(
        (item) => item.context.genre === "adr" || item.subtype === "adr",
      );
      const text = fileTextFor(ctx, file) ?? items.map((item) => item.text).join("\n");
      const structure = parseMarkdown(file, text, () => true);
      const isAdr =
        isAdrItem ||
        structure.genre === "adr" ||
        structure.adr !== undefined ||
        /(?:^|\/)adrs?\//i.test(file) ||
        /^\d{3,4}[-_]/.test(file.split("/").pop() ?? "");
      if (!isAdr || structure.adr === undefined) continue;
      const adr = structure.adr;
      const checks: { missing: boolean; element: string; evidence: string }[] = [
        {
          missing: !adr.hasStatusField,
          element: "status",
          evidence: "ADR has no status field",
        },
        {
          missing: adr.decisionHeadingCount === 0,
          element: "decision",
          evidence: "ADR has no decision heading or section",
        },
        {
          missing: !adr.numberedFilename,
          element: "numbered filename",
          evidence: "ADR filename has no leading number",
        },
      ];
      for (const check of checks) {
        if (!check.missing) continue;
        findings.push(
          finding(
            "CQ-DOC-003",
            "docs",
            file,
            1,
            check.element,
            check.evidence,
            `${file}:${items[0]?.location.startLine ?? 1}:docs`,
          ),
        );
      }
    }
    return findings;
  },
};
