/**
 * Content Quality orchestration (proposal sections 6 and 8.2): turns one finished tool result
 * into a non-blocking feedback plan. Pure and deterministic — no I/O, no Pi imports; file
 * access arrives through `ContentQualityDeps` callbacks. Incremental only: only content inside
 * the successful hunk is evaluated. Malformed events, state, profile, or deps shapes yield an
 * empty plan instead of a throw; unexpected failures inside classification or detection are
 * left to surface so the wiring's fail-open catch can swallow them.
 */

import { classify } from "./classify/surface.ts";
import { detectFindings } from "./detect/registry.ts";
import type { Finding } from "./detect/types.ts";
import { type ChangedHunk, changesFromToolResult } from "./extract/changes.ts";
import { profileForPath } from "./extract/languages.ts";
import { scan } from "./extract/lexer.ts";
import type { ContentItem } from "./extract/types.ts";
import { composeFeedback, orderFindings } from "./feedback/compose.ts";
import {
  type ContentQualitySessionState,
  recordReported,
  suppressionKey,
} from "./feedback/state.ts";
import { RULES_BY_ID } from "./policy/catalog.ts";
import type { ContentQualityProfile } from "./policy/profile.ts";

export { resetContentQualityState } from "./feedback/state.ts";

export interface ContentQualityDeps {
  fileExists(path: string): boolean;
  readFile(path: string): string | null;
  otherDocs?: readonly { file: string; text: string }[];
}

export interface FeedbackPlan {
  message: string | null;
  reported: Finding[];
  dropped: number;
}

/** The slice of a finished tool result the evaluation reads; `input` is guarded at runtime. */
export interface ContentQualityToolResultEvent {
  toolName: string;
  input: unknown;
  isError: boolean;
  toolCallId: string;
}

const FALLBACK_MAX_CONTENT_BYTES_PER_CALL = 65536;
const FALLBACK_MAX_FINDINGS_PER_TOOL_CALL = 3;
const FALLBACK_MAX_FINDINGS_PER_SESSION = 12;

const encoder = new TextEncoder();

function emptyPlan(): FeedbackPlan {
  return { message: null, reported: [], dropped: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function validState(state: unknown): state is ContentQualitySessionState {
  if (!isRecord(state)) return false;
  return (
    state.suppressedKeys instanceof Set &&
    typeof state.reportedCount === "number" &&
    Number.isFinite(state.reportedCount)
  );
}

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/** Classify every hunk through the T2 pipeline (language, lexer, classifier) and merge items. */
function itemsFromHunks(
  event: ContentQualityToolResultEvent,
  hunks: readonly ChangedHunk[],
  profile: ContentQualityProfile,
): ContentItem[] {
  const items: ContentItem[] = [];
  for (const hunk of hunks) {
    if (typeof hunk.file !== "string" || hunk.file === "" || typeof hunk.added !== "string") {
      continue;
    }
    const language = profileForPath(hunk.file);
    if (language === null) continue;
    const scanned = scan(language, hunk.added);
    const classified = classify({
      file: hunk.file,
      text: hunk.added,
      language,
      items: scanned,
      change: {
        added: hunk.added,
        ...(hunk.oldText !== undefined ? { oldText: hunk.oldText } : {}),
        ...(hunk.newText !== undefined ? { newText: hunk.newText } : {}),
        ...(hunk.wholeFile !== undefined ? { wholeFile: hunk.wholeFile } : {}),
      },
      origin: { toolCallId: event.toolCallId, toolName: event.toolName },
      profile,
    });
    items.push(...classified);
  }
  return items;
}

/**
 * Evaluate one finished tool result into a feedback plan and update the session state for the
 * findings actually reported. Returns an empty plan when the module or profile is disabled,
 * the result is an error, there are no recognizable changes, the changed text exceeds
 * `maxContentBytesPerCall` (skipped, never truncated), or nothing classifies/detects.
 * Suppressed findings (identical wording already reported this session) are dropped without
 * counting toward `dropped`; budget excess beyond the per-call and remaining per-session caps
 * is counted as `dropped`.
 */
export function evaluateToolResult(
  event: ContentQualityToolResultEvent,
  state: ContentQualitySessionState,
  profile: ContentQualityProfile,
  deps: ContentQualityDeps,
): FeedbackPlan {
  if (!isRecord(event) || typeof event.toolName !== "string" || event.toolName === "") {
    return emptyPlan();
  }
  if (!isRecord(profile) || profile.enabled !== true) return emptyPlan();
  if (event.isError === true) return emptyPlan();
  if (!validState(state)) return emptyPlan();

  const hunks = changesFromToolResult({
    toolName: event.toolName,
    input: isRecord(event.input) ? event.input : {},
    isError: false,
    toolCallId: typeof event.toolCallId === "string" ? event.toolCallId : "",
  });
  if (hunks.length === 0) return emptyPlan();

  const maxContentBytes = positiveInt(
    profile.maxContentBytesPerCall,
    FALLBACK_MAX_CONTENT_BYTES_PER_CALL,
  );
  let changedBytes = 0;
  for (const hunk of hunks) {
    if (typeof hunk.added === "string") changedBytes += byteLength(hunk.added);
  }
  if (changedBytes > maxContentBytes) return emptyPlan();

  const items = itemsFromHunks(event, hunks, profile);
  if (items.length === 0) return emptyPlan();

  const fileExists =
    isRecord(deps) && typeof deps.fileExists === "function"
      ? deps.fileExists
      : (): boolean => false;
  const readFile =
    isRecord(deps) && typeof deps.readFile === "function"
      ? deps.readFile
      : (): string | null => null;
  // otherDocs scanning is only worthwhile for docs-surface items; never touch the getter
  // otherwise (access it at most once, and only when a docs item exists).
  const needsOtherDocs = items.some((item) => item.surface === "docs");
  let otherDocs: ContentQualityDeps["otherDocs"];
  if (needsOtherDocs && isRecord(deps)) {
    const candidate = deps.otherDocs;
    otherDocs = Array.isArray(candidate) ? candidate : undefined;
  }

  const findings = detectFindings({
    items,
    hunks,
    profile,
    fileExists,
    readFile,
    ...(otherDocs !== undefined ? { otherDocs } : {}),
  });

  // Deduplicate identical findings within this batch by suppression key before budgets, so
  // the same content twice in one call is reported (and counted) only once; then drop
  // findings already suppressed earlier in the session.
  const seenKeys = new Set<string>();
  const fresh: Finding[] = [];
  for (const finding of findings) {
    const key = suppressionKey(finding);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (!state.suppressedKeys.has(key)) fresh.push(finding);
  }
  const ordered = orderFindings(fresh, RULES_BY_ID);

  const perCall = positiveInt(profile.maxFindingsPerToolCall, FALLBACK_MAX_FINDINGS_PER_TOOL_CALL);
  const perSession = positiveInt(profile.maxFindingsPerSession, FALLBACK_MAX_FINDINGS_PER_SESSION);
  const remaining = Math.max(0, perSession - state.reportedCount);
  const limit = Math.min(perCall, remaining);
  const reported = ordered.slice(0, limit);
  const dropped = ordered.length - reported.length;
  if (reported.length === 0) return { message: null, reported: [], dropped };

  const message = composeFeedback({ reported }, reported, RULES_BY_ID);
  if (message === null) return { message: null, reported: [], dropped };

  recordReported(
    state,
    reported.map((finding) => suppressionKey(finding)),
  );
  return { message, reported, dropped };
}
