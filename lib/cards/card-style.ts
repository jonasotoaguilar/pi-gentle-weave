// @ts-nocheck
// Vendored from pi-odd-workspace lib/files panel modules (upstream tsconfig strict:false).
// Which of the two card looks the transcript follows, read from Gentle Shell
// when it is there and from the user's own preference document when it is not.
//
// Styles: "neon" (the rounded `╭ ╮ ╰ ╯ │` frame) and "float" (the `▎` rail, no
// box). FLOAT is the default: an absent host, an absent document and every
// malformed document all read as float.
//
// The choice lives in two places:
//   * the process-wide slot Gentle Shell keeps at
//     `globalThis[Symbol.for("gentle-pi.card-style")]`. It is the LIVE value:
//     the shell refreshes it at startup, on every `session_start` and right
//     after its Customize save, so a change made while this session runs is
//     seen by the very next render — a property read, no watcher, no restart.
//     This is the runtime path.
//   * the strict document `<home>/card-style.json`, written per user by Gentle
//     Shell: `{"schema":"gentle-pi.card-style/v1","style":"neon"|"float"}` and
//     nothing else. It is the fallback when no host is present, and it is read on
//     every render, so a hand edit is visible on the next card. It is also the one
//     thing this package WRITES (`writeCardStyle`), with the host's own bytes, so a
//     host started later reads the same document it wrote itself; while a host runs
//     the write is refused, because the host owns the choice and would not reread it.
// `<home>` resolves `GENTLE_PI_CONFIG_HOME` → `GENTLE_SHELL_CONFIG_HOME` →
// `~/.pi/gentle-ai`, in that order.
//
// One decision order, never a guess and never a throw:
//     global slot → preference document → float
// A slot holding a known style always wins, because that is what the running
// shell says; a slot holding anything else is not a decision and the document
// answers. A missing, unreadable, malformed, wrong-schema, extra-key or
// unknown-style document reads as float.
//
// `resolveCardStyle()` reports which branch answered (`source`) and why it fell
// back (`reason`) — evidence for a test or a bug report, never painted into a
// card. `cardStyle()` is the same decision without the report and is what the
// card substrate calls on every render.
//
// There is no cache and no watcher, by design. With a host running the slot is
// live, so a render reads one property. Without a host there is no
// notification channel for a document edit, so the document is read on EVERY
// render, which is what makes an edit made while no host runs visible on the
// next render instead of at the next `session_start`. One small synchronous
// read per render (a few hundred bytes, no network, no directory walk) is an
// accepted cost: it is a decision, not an oversight. Nothing is cached across
// calls, so two renders can never disagree with the file on disk.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CARD_STYLE = {
  NEON: "neon",
  FLOAT: "float",
};

// The exact document Gentle Shell writes: this schema string and the one style.
const CARD_STYLE_SCHEMA = "gentle-pi.card-style/v1";
const CARD_STYLE_FILE = "card-style.json";

// The slot Gentle Shell resolves the style into. `Symbol.for` is process-wide,
// so every extension copy reads the same cell.
const CARD_STYLE_SLOT = Symbol.for("gentle-pi.card-style");

const isCardStyle = (value) => value === CARD_STYLE.NEON || value === CARD_STYLE.FLOAT;

function envText(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** `<home>`: `GENTLE_PI_CONFIG_HOME` → `GENTLE_SHELL_CONFIG_HOME` → `~/.pi/gentle-ai`. */
function cardStyleHome(env) {
  const source = env !== null && typeof env === "object" ? env : {};
  const explicit =
    envText(source.GENTLE_PI_CONFIG_HOME) ?? envText(source.GENTLE_SHELL_CONFIG_HOME);
  if (explicit !== undefined) return explicit;
  try {
    return join(homedir(), ".pi", "gentle-ai");
  } catch {
    // No usable home directory: there is no document to read.
    return null;
  }
}

/** The document path for one home, or null when no home resolves. */
function cardStyleFile(options) {
  const chosen =
    options !== null &&
    typeof options === "object" &&
    envText(options.gentlePiConfigHome) !== undefined
      ? options.gentlePiConfigHome
      : cardStyleHome(process.env);
  return chosen === null || chosen === undefined || chosen === ""
    ? null
    : join(chosen, CARD_STYLE_FILE);
}

/** The live slot value, or undefined when the host is absent or the cell holds something else. */
function slotStyle() {
  try {
    const value = globalThis[CARD_STYLE_SLOT];
    return isCardStyle(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The style a document states, or undefined when it states nothing usable. The
 * document is strict: exactly `schema` and `style`, the schema string verbatim
 * and one of the two known styles.
 */
function parseCardStyleFile(raw) {
  if (typeof raw !== "string") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (Object.keys(value).length !== 2) return undefined;
  if (value.schema !== CARD_STYLE_SCHEMA) return undefined;
  if (!Object.hasOwn(value, "style")) return undefined;
  return isCardStyle(value.style) ? value.style : undefined;
}

/**
 * The document branch of the decision, read fresh from `globalFile` on every call
 * that reaches it: there is no cache, so every render answers with the style the file states now.
 * Every failure reads as float and says which one it was.
 */
function readFileResolution(globalFile) {
  if (globalFile === null) {
    return { style: CARD_STYLE.FLOAT, source: "default", reason: "missing_file", globalFile };
  }
  let raw: string;
  try {
    raw = readFileSync(globalFile, "utf8");
  } catch (error) {
    const missing = error !== null && typeof error === "object" && error.code === "ENOENT";
    return {
      style: CARD_STYLE.FLOAT,
      source: "default",
      reason: missing ? "missing_file" : "unreadable_file",
      globalFile,
    };
  }
  const style = parseCardStyleFile(raw);
  if (style === undefined)
    return { style: CARD_STYLE.FLOAT, source: "default", reason: "malformed_file", globalFile };
  return { style, source: "file", reason: null, globalFile };
}

/**
 * The whole decision: the live slot, else the document read now, else float. The
 * document is read only when the slot cannot answer, so a hosted render never
 * touches the disk.
 */
function resolution(options) {
  const slot = slotStyle();
  const globalFile = cardStyleFile(options);
  if (slot !== undefined) return { style: slot, source: "slot", reason: "slot", slot, globalFile };
  const file = readFileResolution(globalFile);
  return {
    style: file.style,
    source: file.source,
    reason: file.reason,
    slot: undefined,
    globalFile,
  };
}

/**
 * Where the style came from and why it fell back — `{style, source, reason,
 * slot, globalFile}`. Same decision as `cardStyle()`, with the report attached.
 */
function resolveCardStyle(options) {
  return resolution(options);
}

/** The style a card must be drawn in: the slot, else the document, else float. Never throws. */
function cardStyle(options) {
  return resolution(options).style;
}

/**
 * Write the preference document the reader answers from, with the host's own bytes, and report what
 * happened: `{ok: true, style, globalFile}`, or `{ok: false, reason}` with `host`, `invalid` or `io`.
 * Never throws.
 *
 * `host` is a REFUSAL, not a failure: while the live slot holds a known style the choice belongs to
 * the running host, which rereads this file only at its startup or after its own Customize save, so a
 * write now would not take effect and would drift from the style the host shows. Nothing is written
 * in that case, in `invalid` or in `io`, and an existing document is left exactly as it was.
 *
 * The bytes are the host's (`parseCardStyleFile` accepts them and the host reads them unchanged) and
 * they land atomically: a temporary file in the same directory, renamed over the document, so a
 * concurrent read sees the old preference or the new one and never a partial one. A temporary file
 * that survives a failure is removed, so a refused write leaves no evidence behind.
 *
 * `<home>` is the reader's own resolution (`cardStyleHome`), never a second one: a write this package
 * makes is a write the reader answers from.
 */
function writeCardStyle(style, env) {
  if (!isCardStyle(style)) return { ok: false, reason: "invalid" };
  // The slot branch of `resolveCardStyle`, asked without reading the document.
  if (slotStyle() !== undefined) return { ok: false, reason: "host" };
  const home = env === undefined || env === null ? cardStyleHome(process.env) : cardStyleHome(env);
  if (home === null) return { ok: false, reason: "io" };
  const globalFile = join(home, CARD_STYLE_FILE);
  const temporary = `${globalFile}.${randomUUID()}.tmp`;
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(temporary, `${JSON.stringify({ schema: CARD_STYLE_SCHEMA, style })}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, globalFile);
  } catch {
    return { ok: false, reason: "io" };
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The rename consumed it, or it was never created: both leave no temporary behind.
    }
  }
  return { ok: true, style, globalFile };
}

export {
  CARD_STYLE,
  CARD_STYLE_FILE,
  CARD_STYLE_SCHEMA,
  CARD_STYLE_SLOT,
  cardStyle,
  cardStyleFile,
  cardStyleHome,
  parseCardStyleFile,
  resolveCardStyle,
  writeCardStyle,
};
