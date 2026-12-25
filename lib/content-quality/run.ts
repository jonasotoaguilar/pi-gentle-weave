/**
 * Content Quality orchestration (proposal sections 6 and 8.2): turns one finished tool result
 * into a non-blocking feedback plan. Pure and deterministic — no I/O, no Pi imports; file
 * access arrives through `ContentQualityDeps` callbacks. Selection is symbol-aware:
 * `write` evaluates the whole file; `edit`/`multiedit`/`str_replace`/`apply_patch`/`patch`
 * evaluate comments inside the located hunk, all comments owned by symbols the hunk overlaps
 * in the post-edit file, and the file's file-level comments — falling back to hunk-fragment
 * comments only when the post-edit file cannot be read or the fragment cannot be located.
 * Malformed events, state, profile, or deps shapes yield an
 * empty plan instead of a throw; unexpected failures inside classification or detection are
 * left to surface so the wiring's fail-open catch can swallow them.
 */

import { classify } from "./classify/surface.ts";
import { detectFindings } from "./detect/registry.ts";
import type { Finding } from "./detect/types.ts";
import { type ChangedHunk, changesFromToolResult } from "./extract/changes.ts";
import { profileForPath } from "./extract/languages.ts";
import { scan } from "./extract/lexer.ts";
import { scanSymbols } from "./extract/symbols.ts";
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
/** Post-edit files are only read for symbol selection up to the host deps' 256 KiB bound. */
const MAX_POST_EDIT_BYTES = 256 * 1024;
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

/** Classify one hunk fragment through the T2 pipeline (language, lexer, classifier). */
function itemsFromHunkFragment(
  event: ContentQualityToolResultEvent,
  hunk: ChangedHunk,
  profile: ContentQualityProfile,
): ContentItem[] {
  const language = profileForPath(hunk.file);
  if (language === null) return [];
  const scanned = scan(language, hunk.added);
  return classify({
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
}

/** Per-call cache so each changed file is read, symbol-scanned, and lexed once per evaluation. */
interface FileSnapshot {
  text: string | null;
  index?: ReturnType<typeof scanSymbols>;
  scanned?: ReturnType<typeof scan>;
}
type FileCache = Map<string, FileSnapshot>;

function snapshotFor(
  file: string,
  readFile: (path: string) => string | null,
  cache: FileCache,
): FileSnapshot {
  let snapshot = cache.get(file);
  if (snapshot === undefined) {
    let text: string | null;
    try {
      text = readFile(file);
    } catch {
      text = null;
    }
    snapshot = { text: typeof text === "string" ? text : null };
    cache.set(file, snapshot);
  }
  return snapshot;
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

/** 1-based line span of `fragment` located at `offset` in `text`. */
function lineSpanAt(
  text: string,
  offset: number,
  fragment: string,
): { startLine: number; endLine: number } {
  const startLine = text.slice(0, offset).split("\n").length;
  const newlines = (fragment.match(/\n/g) ?? []).length;
  const endLine = fragment.endsWith("\n")
    ? startLine + Math.max(0, newlines - 1)
    : startLine + newlines;
  return { startLine, endLine };
}

/**
 * Symbol-aware selection for one edit-like hunk: locate `newText` in the post-edit
 * file, then select (a) comment spans intersecting the hunk, (b) every comment owned by
 * symbols whose declaration/body range overlaps the hunk, and (c) file-level comments.
 * Returns `null` when selection is impossible (file unreadable/oversized, fragment not
 * locatable), so the caller falls back to fragment-only evaluation and never guesses owners.
 */
function itemsFromHunkSymbolScoped(
  event: ContentQualityToolResultEvent,
  hunk: ChangedHunk,
  profile: ContentQualityProfile,
  readFile: (path: string) => string | null,
  cache: FileCache,
  fileTexts: Record<string, string>,
): ContentItem[] | null {
  const fragment = hunk.newText ?? hunk.added;
  if (typeof fragment !== "string" || fragment.trim() === "") return null;
  const snapshot = snapshotFor(hunk.file, readFile, cache);
  const postText = snapshot.text;
  if (typeof postText !== "string" || postText === "") return null;
  if (byteLength(postText) > MAX_POST_EDIT_BYTES) return null;
  const offset = postText.indexOf(fragment);
  if (offset < 0) return null;
  const language = profileForPath(hunk.file);
  if (language === null) return null;
  fileTexts[hunk.file] = postText;

  const hunkSpan = lineSpanAt(postText, offset, fragment);
  if (snapshot.index === undefined) snapshot.index = scanSymbols(hunk.file, postText);
  const index = snapshot.index;
  const selected: { startLine: number; endLine: number }[] = [];
  const allSpans = [
    ...index.symbols.flatMap((s) => [...s.attachedComments, ...s.bodyComments]),
    ...index.fileComments,
  ];
  // (a) Comments intersecting the hunk (edited/added comments, comment-only edits included).
  for (const span of allSpans) {
    if (overlaps(span.startLine, span.endLine, hunkSpan.startLine, hunkSpan.endLine)) {
      selected.push(span);
    }
  }
  // (b) All comments owned by affected symbols (declaration/body overlaps the hunk).
  for (const symbol of index.symbols) {
    if (overlaps(symbol.startLine, symbol.endLine, hunkSpan.startLine, hunkSpan.endLine)) {
      selected.push(...symbol.attachedComments, ...symbol.bodyComments);
    }
  }
  // (c) File-level comments are reviewed on any change of the file (session suppression applies).
  selected.push(...index.fileComments);

  if (snapshot.scanned === undefined) snapshot.scanned = scan(language, postText);
  const classified = classify({
    file: hunk.file,
    text: postText,
    language,
    items: snapshot.scanned,
    change: {
      added: hunk.added,
      ...(hunk.oldText !== undefined ? { oldText: hunk.oldText } : {}),
      ...(hunk.newText !== undefined ? { newText: hunk.newText } : {}),
      ...(hunk.wholeFile !== undefined ? { wholeFile: hunk.wholeFile } : {}),
    },
    origin: { toolCallId: event.toolCallId, toolName: event.toolName },
    // The per-call byte bound was already applied to the changed text; the whole-file
    // classification must not drop selected items merely for their position in the file.
    profile: { ...profile, maxContentBytesPerCall: Number.MAX_SAFE_INTEGER },
  });
  return classified.filter((item) =>
    selected.some((span) =>
      overlaps(item.location.startLine, item.location.endLine, span.startLine, span.endLine),
    ),
  );
}

/** Classify every hunk (symbol-aware where possible, fragment fallback otherwise) and merge items. */
function itemsFromHunks(
  event: ContentQualityToolResultEvent,
  hunks: readonly ChangedHunk[],
  profile: ContentQualityProfile,
  readFile: (path: string) => string | null,
  cache: FileCache,
  fileTexts: Record<string, string>,
): ContentItem[] {
  const items: ContentItem[] = [];
  const seen = new Set<string>();
  const push = (batch: readonly ContentItem[]): void => {
    for (const item of batch) {
      const key = `${item.location.file}:${item.location.startLine}:${item.location.endLine}:${item.surface}:${item.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  };
  for (const hunk of hunks) {
    if (typeof hunk.file !== "string" || hunk.file === "" || typeof hunk.added !== "string") {
      continue;
    }
    // `write` (wholeFile) evaluates the whole file as before; edit-like hunks try
    // symbol-aware selection on the post-edit file and fall back to the fragment.
    const scoped =
      hunk.wholeFile === true
        ? null
        : itemsFromHunkSymbolScoped(event, hunk, profile, readFile, cache, fileTexts);
    push(scoped ?? itemsFromHunkFragment(event, hunk, profile));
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

  const fileExists =
    isRecord(deps) && typeof deps.fileExists === "function"
      ? deps.fileExists
      : (): boolean => false;
  const readFile =
    isRecord(deps) && typeof deps.readFile === "function"
      ? deps.readFile
      : (): string | null => null;
  const fileTexts: Record<string, string> = {};
  const cache: FileCache = new Map();
  const cachedReadFile = (file: string): string | null => snapshotFor(file, readFile, cache).text;
  const items = itemsFromHunks(event, hunks, profile, readFile, cache, fileTexts);
  if (items.length === 0) return emptyPlan();

  const findings = detectFindings({
    items,
    hunks,
    profile,
    fileExists,
    readFile: cachedReadFile,
    fileTexts,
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
