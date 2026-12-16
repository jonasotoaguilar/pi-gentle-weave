// @ts-nocheck
// Vendored from pi-odd-workspace lib/files panel modules (upstream tsconfig strict:false).
// The file picker's insertion form: the picker emits paths relative to the
// scope root it browsed, and this turns that payload into the exact text pasted
// into the prompt. Pure, so both forms are testable without a Pi session or a
// repository: a file of the session's own checkout travels as `@` plus its path
// from the session cwd, and any other file — another worktree, a path outside
// the cwd — travels as its real absolute path, because Pi resolves `@` against
// the session cwd and does not expand `~`.

import { posix } from "node:path";

// The repository's own path style is forward slashes, and Pi resolves the same
// form on every platform; a Windows path accepts them too.
function forwardSlashes(path) {
  return String(path).replace(/\\/g, "/");
}

function normalizedPath(path) {
  const slashed = forwardSlashes(path).trim();
  if (slashed.length === 0) return "";
  const normalized = posix.normalize(slashed);
  return normalized === "." ? "" : normalized;
}

function relativeToScope(relative) {
  return normalizedPath(relative).replace(/^(\.\/)+/, "");
}

function scopeRoot(root) {
  const normalized = normalizedPath(root);
  return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

// The file's real absolute path: the scope root joined with its path in it.
function absolutePath(root, relative) {
  const base = scopeRoot(root);
  return posix.normalize(base.length === 0 ? `/${relative}` : `${base}/${relative}`);
}

// The path of `absolute` below `cwd`, or undefined when the file is not under it.
function pathBelow(cwd, absolute) {
  const base = scopeRoot(cwd);
  if (base.length === 0) return undefined;
  const prefix = base.endsWith("/") ? base : `${base}/`;
  return absolute.startsWith(prefix) ? absolute.slice(prefix.length) : undefined;
}

// True for a path already absolute, so it is never prefixed a second time.
function isAbsolutePath(path) {
  return path.startsWith("/") || /^[A-Za-z]:\//.test(path);
}

// One file's reference. A file below the session cwd is `@` plus its path from
// that cwd, which is what Pi resolves (`@AGENTS.md`), never the path from the
// repository root: a session started in a subdirectory would name another file.
// Any other file -- outside the cwd, from another checkout, or a name that would
// read as a home reference -- is its real absolute path.
function fileReference(scope, relative) {
  const path = relativeToScope(relative);
  if (path.length === 0) return "";
  if (isAbsolutePath(path)) return path;
  const scopeInfo = scope || {};
  const absolute = absolutePath(scopeInfo.root || "", path);
  if (scopeInfo.kind !== "main") return absolute;
  const fromCwd = pathBelow(scopeInfo.cwd || "", absolute);
  return fromCwd === undefined || fromCwd.startsWith("~") ? absolute : `@${fromCwd}`;
}

// A comment is one line of the listing: a break or a run of whitespace inside it
// becomes a single space, so one note can never break the row shape.
function oneLine(comment) {
  if (comment === undefined || comment === null) return "";
  return String(comment).replace(/\s+/g, " ").trim();
}

// A note with a line range is a fragment; a note without one comments the whole
// file, which is the file's own row and appends no range.
function isFragment(note) {
  return Number.isInteger(note.start) && Number.isInteger(note.end);
}

// The notes of one file in listing order: the whole-file note first -- it is the
// file's own row -- then its fragments ascending by start line.
function listingOrder(notes) {
  return notes.slice().sort((left, right) => {
    const leftFragment = isFragment(left);
    if (leftFragment !== isFragment(right)) return leftFragment ? 1 : -1;
    return leftFragment ? left.start - right.start : 0;
  });
}

// The notes of every listed file, keyed the way a reference normalises a path, so
// a note reaches its file however its separators are spelled.
function notesByPath(notes) {
  const grouped = new Map();
  for (const note of Array.isArray(notes) ? notes : []) {
    if (note === null || typeof note !== "object") continue;
    const key = normalizedPath(note.path);
    if (key.length === 0) continue;
    const own = grouped.get(key);
    if (own === undefined) grouped.set(key, [note]);
    else own.push(note);
  }
  return grouped;
}

function noteLine(reference, note) {
  const range = isFragment(note) ? `:${note.start}-${note.end}` : "";
  const comment = oneLine(note.comment);
  return `- ${reference}${range}${comment.length === 0 ? "" : ` · ${comment}`}`;
}

// The text a send inserts once the picker holds fragments or comments: one row
// per selected file, in the order the picker gives and never re-sorted here, the
// file's own fragments following it ascending by start line. The reference is
// today's `@` form, a fragment appends `:start-end`, and a comment appends
// ` · text`. A note for a file that is not selected is ignored.
function formatFileNotes(relativePaths, notes, scope) {
  const grouped = notesByPath(notes);
  const rows = [];
  for (const relative of Array.isArray(relativePaths) ? relativePaths : []) {
    const reference = fileReference(scope, relative);
    if (reference.length === 0) continue;
    const own = grouped.get(normalizedPath(relative));
    if (own === undefined) {
      rows.push(`- ${reference}`);
      continue;
    }
    for (const note of listingOrder(own)) rows.push(noteLine(reference, note));
  }
  return rows.join("\n");
}

// The exact text Enter pastes for the chosen files: one reference per file,
// space-separated, in the order given, with no leading, trailing or doubled
// separator. A repeated file is named once.
function formatFileInsertion(relativePaths, scope) {
  const references = [];
  for (const relative of Array.isArray(relativePaths) ? relativePaths : []) {
    const reference = fileReference(scope, relative);
    if (reference.length > 0 && !references.includes(reference)) references.push(reference);
  }
  return references.join(" ");
}

export { fileReference, formatFileInsertion, formatFileNotes };
