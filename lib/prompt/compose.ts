/**
 * Additive, idempotent system prompt composition (PRD section 11).
 *
 * The base prompt is preserved byte-for-byte: a role block is inserted at an exact
 * deterministic anchor, and every composition writes a versioned marker line so a second
 * composition is a no-op. Explore (and unknown roles) get no block.
 */

import type { AgentRole } from "../types.ts";
import { ANCHORS_V1, type AnchorSet } from "./anchors.ts";
import { ORCHESTRATOR_BLOCK, WORKER_BLOCK } from "./blocks.ts";

export type PromptRole = AgentRole | "orchestrator";

export type PromptAnchor =
  | "parallel_writers"
  | "safety_heading"
  | "delegation_heading"
  | "append"
  | "none";

export interface ComposeOptions {
  /** Anchor data to use; defaults to ANCHORS_V1. */
  anchors?: AnchorSet;
  /** Disabled composition returns the base prompt unchanged. */
  disabled?: boolean;
}

export interface ComposeResult {
  prompt: string;
  anchor: PromptAnchor;
  inserted: boolean;
}

interface Placement {
  anchor: Exclude<PromptAnchor, "none">;
  offset: number;
}

interface ScannedLine {
  text: string;
  start: number;
  /** Offset of the following line (after the newline), or the line end at EOF. */
  next: number;
}

const HEADING = /^(#{1,6})\s/;
const NO_HEADING_LEVEL = 7;

export function composeSystemPrompt(
  basePrompt: string,
  role: PromptRole,
  options: ComposeOptions = {},
): ComposeResult {
  const unchanged: ComposeResult = { prompt: basePrompt, anchor: "none", inserted: false };
  if (options.disabled === true) return unchanged;

  const block = roleBlock(role);
  if (block === null) return unchanged;

  const anchors = options.anchors ?? ANCHORS_V1;
  const marker = `<!-- pi-workspaces:${anchors.version}:${role} -->`;
  if (hasMarkerLine(basePrompt, marker)) return unchanged;

  const placement = locatePlacement(basePrompt, anchors);
  return {
    prompt: insertChunk(basePrompt, placement.offset, marker, block),
    anchor: placement.anchor,
    inserted: true,
  };
}

function roleBlock(role: PromptRole): string | null {
  switch (role) {
    case "orchestrator":
      return ORCHESTRATOR_BLOCK;
    case "worker":
      return WORKER_BLOCK;
    default:
      // Verify is untouched like explore and every other non-worker agent.
      return null;
  }
}

function locatePlacement(text: string, anchors: AnchorSet): Placement {
  const lines = scanLines(text);

  const anchorLine = lines.find((line) => line.text.includes(anchors.parallelWriters));
  if (anchorLine !== undefined) {
    return { anchor: "parallel_writers", offset: anchorLine.next };
  }

  for (let index = 0; index < anchors.headings.length; index += 1) {
    const heading = anchors.headings[index] ?? "";
    const lineIndex = lines.findIndex((line) => line.text.trim() === heading);
    if (lineIndex === -1) continue;

    const level = headingLevel(lines[lineIndex]?.text ?? "");
    return {
      anchor: index === 0 ? "safety_heading" : "delegation_heading",
      offset: findSectionEnd(lines, lineIndex, level, text.length),
    };
  }

  return { anchor: "append", offset: text.length };
}

function hasMarkerLine(text: string, marker: string): boolean {
  return scanLines(text).some((line) => line.text.trim() === marker);
}

function scanLines(text: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  let start = 0;

  for (;;) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    lines.push({
      text: text.slice(start, end),
      start,
      next: newline === -1 ? end : end + 1,
    });
    if (newline === -1) break;
    start = newline + 1;
  }

  return lines;
}

function headingLevel(line: string): number {
  const match = HEADING.exec(line);
  return match === null ? NO_HEADING_LEVEL : (match[1] ?? "").length;
}

function findSectionEnd(
  lines: ScannedLine[],
  headingIndex: number,
  level: number,
  textLength: number,
): number {
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    if (headingLevel(line.text) <= level) return line.start;
  }
  return textLength;
}

function insertChunk(text: string, offset: number, marker: string, block: string): string {
  const before = text.slice(0, offset);
  const after = text.slice(offset);

  const lead =
    before === "" || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const trail = after === "" || after.startsWith("\n") ? "\n" : "\n\n";

  return `${before}${lead}${marker}\n\n${block}${trail}${after}`;
}
