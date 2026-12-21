/**
 * Change capture adapters (proposal section 4.1): normalize a finished tool result into
 * per-file hunks the lexer can scan. Fail-open everywhere — anything unrecognized or
 * unparseable yields `[]`, never an exception.
 *
 * `apply_patch` note: the installed Pi coding-agent (1.10) ships no `apply_patch` tool
 * definition — its file tools are `edit` (`{path, edits[]}`) and `write`
 * (`{path, content}`) — so this adapter accepts the generic patch-text shapes other
 * hosts use, in `input.patch`: unified diffs (`diff --git` sections with `@@` hunks)
 * and the `*** Begin Patch` / `*** Update File:` format. Anything else returns `[]`.
 *
 * `codemode` itself returns `[]` at the top level: it has no hunks of its own. Edits
 * a script makes through nested `edit`/`write` calls arrive as their own `tool_result`
 * events with `parentToolCallId` and pass through these adapters like direct calls.
 * `bash`-mediated writes expose no old/new text and stay unobserved.
 */

export interface ChangedHunk {
  file: string;
  /** Text the lexer/classifier scans: the added content (or added fragment). */
  added: string;
  wholeFile?: boolean;
  oldText?: string;
  newText?: string;
}

export interface ToolResultEventLike {
  toolName: string;
  input: Record<string, unknown>;
  isError: boolean;
  toolCallId: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function fileOf(input: Record<string, unknown>): string | null {
  return (
    asString(input.path) ??
    asString(input.file_path) ??
    asString(input.filePath) ??
    asString(input.file)
  );
}

function editHunks(input: Record<string, unknown>): ChangedHunk[] {
  const file = fileOf(input);
  if (file === null || file === "") return [];
  const hunks: ChangedHunk[] = [];
  const edits = input.edits;
  if (Array.isArray(edits)) {
    for (const entry of edits) {
      const record = asRecord(entry);
      const newText = record === null ? null : asString(record.newText);
      if (newText === null) continue;
      const oldText = record === null ? null : asString(record.oldText);
      hunks.push({
        file,
        added: newText,
        ...(oldText !== null ? { oldText } : {}),
        newText,
      });
    }
    return hunks;
  }
  const newText = asString(input.newText);
  const oldText = asString(input.oldText);
  if (newText !== null) {
    hunks.push({
      file,
      added: newText,
      ...(oldText !== null ? { oldText } : {}),
      newText,
    });
  }
  return hunks;
}

interface PatchSection {
  file: string;
  addedLines: string[];
  removedLines: string[];
}

function flushSection(section: PatchSection, hunks: ChangedHunk[]): void {
  if (section.file === "" || section.addedLines.length === 0) return;
  const added = section.addedLines.join("\n");
  hunks.push({
    file: section.file,
    added,
    oldText: section.removedLines.join("\n"),
    newText: added,
  });
}

/** Parse unified-diff (`diff --git`) and `*** Begin Patch` texts into per-hunk changes. */
export function parsePatchText(patch: string): ChangedHunk[] {
  const lines = patch.split("\n");
  // A `*** Begin Patch` text is only valid when closed by `*** End Patch`; a truncated patch
  // would otherwise yield partial hunks and false feedback, so it fails open with [].
  const beginPatch = lines.some((line) => line.startsWith("*** Begin Patch"));
  const endPatch = lines.some((line) => line.trimEnd() === "*** End Patch");
  if (beginPatch && !endPatch) return [];
  const hunks: ChangedHunk[] = [];
  let current: PatchSection | null = null;
  let pendingGitFile: string | null = null;

  const startSection = (file: string): void => {
    if (current !== null) flushSection(current, hunks);
    current = { file, addedLines: [], removedLines: [] };
  };

  for (const line of lines) {
    const gitMatch = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (gitMatch !== null) {
      pendingGitFile = gitMatch[2] ?? null;
      continue;
    }
    const updateMatch = line.match(/^\*\*\* (?:Update|Add) File:\s*(.+?)\s*$/);
    if (updateMatch !== null) {
      startSection(updateMatch[1] ?? "");
      continue;
    }
    if (line.trimEnd() === "*** End Patch") break;

    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      const file = target.startsWith("b/") ? target.slice(2) : target;
      if (file !== "/dev/null") startSection(file);
      continue;
    }
    if (line.startsWith("--- ")) {
      if (current === null && pendingGitFile !== null) startSection(pendingGitFile);
      continue;
    }
    if (line.startsWith("@@")) {
      if (current === null && pendingGitFile !== null) startSection(pendingGitFile);
      // A @@ line starts a new hunk within the same file: flush the previous one.
      if (current !== null && (current.addedLines.length > 0 || current.removedLines.length > 0)) {
        flushSection(current, hunks);
        current = { file: current.file, addedLines: [], removedLines: [] };
      }
      continue;
    }
    if (current === null) continue;
    if (line.startsWith("+")) current.addedLines.push(line.slice(1));
    else if (line.startsWith("-")) current.removedLines.push(line.slice(1));
  }
  if (current !== null) flushSection(current, hunks);
  return hunks;
}

/**
 * Normalize a tool result into changed hunks. Error results and unrecognized tools
 * yield `[]` (fail-open); see the module comment for the `apply_patch`/`codemode` notes.
 */
export function changesFromToolResult(event: ToolResultEventLike): ChangedHunk[] {
  if (event.isError) return [];
  const input = asRecord(event.input) ?? {};
  switch (event.toolName) {
    case "write": {
      const file = fileOf(input);
      const content = asString(input.content);
      if (file === null || file === "" || content === null) return [];
      return [{ file, added: content, wholeFile: true }];
    }
    case "edit":
    case "multiedit":
    case "str_replace":
      return editHunks(input);
    case "apply_patch":
    case "patch": {
      const patch = asString(input.patch) ?? asString(input.content);
      if (patch === null || patch === "") return [];
      try {
        return parsePatchText(patch);
      } catch {
        return [];
      }
    }
    default:
      // Top-level codemode and non-write tools carry no hunks; nested edit/write calls
      // arrive as their own tool_result events.
      return [];
  }
}
