/**
 * String anchor detection (proposal section 4.2): decide a string's surface from the
 * surrounding lexical context — the previous significant token, the enclosing line,
 * or the enclosing call/property name — never from whether the string "looks like" a
 * message. Structural (syntactic-position) anchors outrank bare-name anchors; when no
 * cue is recognized the anchor is `unknown`/`none` and the classifier abstains.
 */

import type { AnchorKind, Confidence, StringAnchor } from "./types.ts";

export type { AnchorKind, StringAnchor };

const UNKNOWN: StringAnchor = { kind: "unknown", confidence: "none" };

/** How far before a string to look for its syntactic cue. */
const CONTEXT_WINDOW = 400;

const UI_KEYS = [
  "label",
  "title",
  "placeholder",
  "alt",
  "aria-label",
  "aria-labelledby",
  "aria-describedby",
  "text",
  "caption",
  "hint",
] as const;

function structural(kind: AnchorKind, detail?: string): StringAnchor {
  return detail === undefined
    ? { kind, confidence: "structural" }
    : { kind, confidence: "structural", detail };
}

function named(kind: AnchorKind, detail?: string): StringAnchor {
  return detail === undefined ? { kind, confidence: "name" } : { kind, confidence: "name", detail };
}

/**
 * Detect the anchor for a string starting at `startOffset` in `source`, by examining
 * the lexical context immediately before it (same statement, back to the last `;`).
 */
export function detectAnchor(source: string, startOffset: number): StringAnchor {
  const windowStart = Math.max(0, startOffset - CONTEXT_WINDOW);
  let prefix = source.slice(windowStart, startOffset);
  const lastSemi = prefix.lastIndexOf(";");
  if (lastSemi >= 0) prefix = prefix.slice(lastSemi + 1);
  const tail = prefix.trimEnd();
  if (tail === "") return UNKNOWN;

  // description key inside an object/schema literal -> agent.tool (structural).
  if (/(["']?)description\1\s*:\s*$/.test(tail))
    return structural("tool-description", "description");

  // throw / raise / Error construction -> CLI error (structural).
  if (/\braise\b[\s\S]*$/.test(tail) && /\braise\s+[\w.]*\(?\s*$/.test(tail)) {
    return structural("error", "raise");
  }
  if (/\bthrow\b[\s\S]*$/.test(tail)) return structural("error", "throw");
  if (/console\.error\s*\(\s*$/.test(tail)) return structural("stderr", "console.error");
  if (
    /new\s+(?:[\w.]*)?Error[\w.]*\s*\(\s*$/.test(tail) ||
    /(?:^|[^.\w])error\s*\(\s*$/.test(tail)
  ) {
    return structural("error", "Error");
  }

  // stderr writes and error logging (structural callee/member cues).
  if (
    /process\.stderr\.write\s*\(\s*$/.test(tail) ||
    /(?:^|[^\w.])stderr\.write\s*\(\s*$/.test(tail)
  ) {
    return structural("stderr", "stderr");
  }
  if (/sys\.stderr\.write\s*\(\s*$/.test(tail)) return structural("stderr", "stderr");
  if (/console\.error\s*\(\s*$/.test(tail)) return structural("stderr", "console.error");

  // help/usage: property key is structural; a help-named variable is name-based.
  if (/["']?(?:help|usage)["']?\s*:\s*$/.test(tail)) return structural("help", "help");
  if (/\b(?:usage|helpText|help|HELP|USAGE)\s*=\s*$/.test(tail)) return named("help", "usage");

  // log calls: console.*/logger.*/logging.* are structural member cues; bare print/echo are names.
  if (/(?:console|logger|logging)\.(?:log|info|warn|warning|debug|trace)\s*\(\s*$/.test(tail)) {
    return structural("log", "log");
  }
  if (/(?:logger|logging)\.error\s*\(\s*$/.test(tail)) return structural("log", "error-log");
  if (/\bprint\s*\(\s*$/.test(tail)) return named("log", "print");
  if (/(?:^|[\s;|&])(?:echo|printf)\s+$/.test(tail)) return named("log", "echo");

  // UI property keys and JSX attributes (structural key position).
  const ariaFirst = tail.match(/(?:^|[^\w-])["']?(aria-[\w-]+)["']?\s*[:=]\s*$/);
  if (ariaFirst?.[1] !== undefined) return structural("ui", ariaFirst[1]);
  for (const key of UI_KEYS) {
    const keyPattern = new RegExp(
      `(?:^|[^\\w-])["']?${key.replace(/-/g, "\\-")}["']?\\s*[:=]\\s*$`,
    );
    if (keyPattern.test(tail)) return structural("ui", key);
  }
  const ariaMatch = tail.match(/["']?(aria-[\w-]+)["']?\s*[:=]\s*$/);
  if (ariaMatch?.[1] !== undefined) return structural("ui", ariaMatch[1]);

  // JSX expression text: >{"..."} — key position is the container brace after `>`.
  if (/>\s*\{\s*$/.test(tail)) return structural("ui", "jsx-text");

  // i18n and toast/notify calls (bare names -> name confidence).
  if (/(?:\bt|i18n\.t|translate|gettext|\.t)\s*\(\s*$/.test(tail)) return named("ui", "i18n");
  const toastMatch = tail.match(/\b(toast|notify|alert|showToast|snackbar)\s*\(\s*$/);
  if (toastMatch?.[1] !== undefined) return named("ui", toastMatch[1]);

  // Bare UI-named assignments (name confidence).
  const nameMatch = tail.match(/\b(label|title|placeholder|text|caption)\s*=\s*$/);
  if (nameMatch?.[1] !== undefined) return named("ui", nameMatch[1]);

  return UNKNOWN;
}
