// @ts-nocheck
// The `## ODD worktrees` section of the primary session's system prompt.
//
// It is appended to `systemPromptOptions.appendSystemPrompt` and nowhere else:
// a handler-returned `systemPrompt` is dropped by pi-claude-shell API, and
// replacing the option would erase the harness's own text. The block is only
// ever added after the existing text, is skipped when it is already there, and
// reaches a primary session only — a named agent gets the primary text of its
// own session, never this one, and a `GENTLE_PI_AGENTS_CHILD` session gets none
// of it. `ODD_WORKTREE_PROMPT=0` turns the block off.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// The heading is the identity of the block, so an already-injected section is
// never added twice.
const SECTION_MARKER = "## ODD worktrees";

// The section text lives in its own Markdown file when the package ships one
// (`assets/prompts/worktree/odd-worktrees.md`). The fallback carries the same
// prose so a package without `assets/` still injects the complete block.
const PROMPT_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "assets",
  "prompts",
  "worktree",
);
const PROMPT_FILE = path.join(PROMPT_DIR, "odd-worktrees.md");
const FALLBACK = `## ODD worktrees

Every ODD is always worked in its own worktree. A request may bundle several tasks: each is assigned
to the ODD in progress it relates to, or to a new ODD if it relates to none. Independent units of work
that edit different files are always worked with parallel agents. Never write in the primary checkout
or on the default branch.

Before the first task of every ODD, execute \`worktree_list\`: if the ODD has a worktree,
\`session_worktree_register\` it; if not, \`worktree_create\` one before the first write.

Every \`subagent_run\` is delegated to its work area: \`workspace_root\` with the worktree's path, or
\`repository_root\` if the path belongs to another project. Only when the work area is the current
checkout are both left empty.

After the merge, \`git pull\` the default branch in the primary checkout, then remove the worktree
(keep its branch).`;

export function readPromptFile(file) {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return text.length > 0 && text.startsWith(SECTION_MARKER) ? text : null;
  } catch {
    return null;
  }
}

// The block one file contributes, or the fallback when the file cannot be used.
export function sectionFromFile(file, fallback) {
  return readPromptFile(file) || fallback;
}

export const SECTION = sectionFromFile(PROMPT_FILE, FALLBACK);

// The names a named-agent event may carry. `agent` itself is listed because a
// plain string there is a named agent too; an object is read through `.name`.
function namedAgentOf(event) {
  if (!event || typeof event !== "object") return null;
  const candidates = [
    event.agentName,
    event.agent,
    event.name,
    event.agent && typeof event.agent === "object" ? event.agent.name : undefined,
    event.subagent && typeof event.subagent === "object" ? event.subagent.name : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
}

function separatorFor(existing) {
  if (existing.endsWith("\n\n")) return "";
  if (existing.endsWith("\n")) return "\n";
  return "\n\n";
}

interface OddWorktreesPromptDeps {
  env?: NodeJS.ProcessEnv;
}

// Append the section for this session to
// `event.systemPromptOptions.appendSystemPrompt`. Returns nothing: the mutation
// is the whole contract, so a host that awaits the handler receives no
// replacement prompt. `deps.env` is the seam: the environment the session runs with.
export function appendOddWorktreesSection(event, deps: OddWorktreesPromptDeps = {}) {
  try {
    const effectiveDeps: OddWorktreesPromptDeps = deps || {};
    const env = effectiveDeps.env || process.env;
    if (env.ODD_WORKTREE_PROMPT === "0") return;

    // A child and a named-agent event get none of it.
    if (env.GENTLE_PI_AGENTS_CHILD === "1") return;
    if (namedAgentOf(event) !== null) return;

    const options = event && event.systemPromptOptions;
    if (!options || typeof options !== "object") return;

    const existing =
      typeof options.appendSystemPrompt === "string" ? options.appendSystemPrompt : "";
    if (existing.includes(SECTION_MARKER)) return;
    // Append-only: every existing byte stays the prefix of the new value.
    options.appendSystemPrompt =
      existing.length === 0 ? SECTION : `${existing}${separatorFor(existing)}${SECTION}`;
  } catch {
    // The prompt block must never break session start.
  }
}
