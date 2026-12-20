---
title: Compatibility — Pi and Gentle Shell capability matrix
owner: TBD
sources:
  - lib/adapter/**
  - lib/api.ts
  - lib/bootstrap.ts
  - extensions/**
verified: f060f31
status: current
---

# Compatibility spike (milestone 1)

Evidence gathered by reading the installed runtimes; **nothing here is a runtime-tested claim yet**. Items marked
*unverified* need integration tests against the real Pi and Gentle Shell before the extension relies on them. Every
Pi-facing test in this repository runs against a fake host (`tests/pi/fake.ts`), not a real Pi session — see
[docs/testing.md](testing.md) for the gate-by-gate status. Nothing here is a claim that a real runtime was exercised.

## Pinned versions

| Component | Version |
|---|---|
| Pi (`@earendil-works/pi-coding-agent`) | 1.10.0 (extensions loaded through jiti) |
| Gentle Shell (npm `gentle-pi`) | 5.3.0, revision `5216dcd92896df71554480b393aeb9a44b9ff260` |

## Packaging

- Entry point: `export default function (pi: ExtensionAPI)`, may be async. Declared in `package.json` as
  `"pi": { "extensions": ["./extensions/pi-workspaces.ts"] }`; TypeScript is loaded directly, so no build step is shipped.
- Host packages (`@earendil-works/pi-*`, `typebox`) are peer dependencies, never regular dependencies.
- Local sources are loaded in place (`pi install ./path` or a path in `settings.json`).

## Capability matrix

| PRD capability | Status | Notes |
|---|---|---|
| Version pinning | supported | See table above |
| Prompt in the primary checkout | supported (no routing) | The prompt runs in place while the session stays unbound; nothing is created or switched, and the write guard refuses writes there until an ODD write routes the session |
| Rebuild a bound session on another cwd | **unsupported in-extension** | Session cwd is recorded and immutable; only the SDK runtime recreates services for a new cwd |
| Session replacement (new / switch / fork) | partial | Available on command contexts only; stale-context hazards when called from event handlers |
| Repository-scoped session directory | partial | `sessionDir` setting / env / flag is process-level |
| Mutate `workspace_root` in `tool_call` | supported | `event.input` is mutable and not re-validated; must run before Gentle Shell's own guard (load order) |
| Code Mode and nested delegation | partial | Interceptable via `parentToolCallId`; Gentle Shell's same-message batch admission ignores nested calls |
| Per-writer worktree injection | partial | `workspace_root` must be an existing worktree of the same clone and is validated against the session registry |
| Explore read-only on the parent | supported | Omitting `workspace_root` keeps the parent cwd |
| Writer surface registry | partial | In-process only; isolated roots never conflict by design |
| Enrich completion before it reaches the model | partial, *unverified* | Completion is a `gentle-agents.result` custom message; enrichment via `message_end` is untested |
| Additive system prompt | partial | `before_agent_start` + `appendSystemPrompt`; ordering depends on extension load order. The Safety anchor exists verbatim upstream |
| Session identity through Gentle Shell | partial | Only the `orchestrator_session_id` tool; an extension can call `pi.setSessionName` directly, bypassing Gentle Shell state |
| ODD progress parsing | unsupported upstream | No exported parser; parsed here from `odd/tasks/<feature>.md`: current gentle-shell bullet tasks with commit-SHA done evidence plus documented legacy Status/Commit table compatibility |
| Two-pane `/workspace` TUI | supported | `ctx.ui.custom` with overlay, `registerCommand`, `registerShortcut`; the list is the current project's workspaces (`A` shows every project as cards) with ODD rows first, tag summary/filter (`in progress`/`finished`/`unfinished`, default `in progress`), fuzzy term search, focus detail facts, `Sessions │ candidates` tabs, and a one-line notices/confirmations row under the header. Each row's state glyph comes from Gentle Shell's `agent-status/*.json` files matched by cwd realpath (stale or missing reads `idle`). `Enter` on any worktree row (including primary) opens it in `/files`; candidate Enter inspects its child in `/files`. No automatic takeover is offered: a foreign live lease shows a compact warning and blocks resume/cleanup/close, with resume Enter hidden as a silent no-op. Cleanup skips live-session roots and children even in force mode and exits without confirmation when nothing remains. `/files` (`alt+p`) lists main and root worktrees only (candidates are reached from `/workspace` inspect), and `/odd` (`alt+o`) reads ODDs across all worktrees |
| Cross-process leases and cleanup locks | not provided | Pi provides none; this package builds them (`lib/registry/`) |
| Native `/resume` routing | partial | Resume uses the session's recorded cwd; correct only while that directory exists |
| `/resume` list scope | Pi limitation | A routed conversation lives in its workspace's own cwd group, so `/resume` shows it under that folder or under the `All` scope (Tab), threaded below the session it continued; the primary checkout's `Current Folder` list does not include it |

## Open runtime questions

- Load order between this extension and Gentle Shell.
- Whether `message_end` can enrich a held `gentle-agents.result` before the model sees it.
- Whether child Pi processes inherit this extension's path.

## Consequences for the design

There is no first-prompt routing: a session in the primary checkout stays unbound, prompts run there,
reads work and writes are refused by the guard naming the next step, and the first ODD write creates or
reuses that ODD's workspace and moves the session when the turn settles. Nothing falls back silently to
writing in the primary checkout.

## Pi 1.10 limits this build works within

Three upstream limits shape the current design. They are properties of Pi 1.10, not temporary gaps in this
repository, and the code depends on them rather than working around them.

1. **A move needs two surfaces, and both exist.** An event handler has no `switchSession`, but a command
   handler does, and `pi.sendUserMessage("/workspace __move <nonce>", { expandPromptTemplates: true })`
   at `agent_settled` reaches it. The pending move therefore writes the routed session file, switches,
   and tells user and model once inside `withSession`. There is no launcher and no prompt holding: the
   package ships no `bin` and no CLI entry point.
2. **No in-place cwd change.** A session records its cwd at start and cannot be rebuilt on another directory from
   inside an extension; only the SDK runtime recreates services for a new cwd. A session that starts in the primary
   checkout stays unbound and write-family tools are blocked there, and moving a conversation between workspaces
   moves its recorded state, never the process cwd.
3. **The session file format is used read-only.** Project session discovery and the panel read Pi's JSONL session
   files — the `session` header for the id, recorded cwd and creation time, a bounded head for the title and first
   user message, and a bounded tail for the latest activity timestamp and latest `session_info` name — and never
   write, truncate, rename or delete one. Activity is Pi's own entry timestamp (header time and file mtime as
   fallbacks), never the registry import time. A header-only or notice-only file is a session that never started:
   it is skipped and never registered or listed, and an existing registry row that proves unstarted is pruned.
   Pi's format is consumed, not produced: a file whose first line is not a `session` header is skipped with that
   reason, and an entry in the middle of a large file is deliberately not read. If Pi changes the format,
   discovery skips files loudly instead of guessing.

## Session replacement is the routing mechanism (Pi 1.10)

A session cannot be rebuilt on another cwd in place, and an extension cannot change a running
session's directory. What Pi does support is replacing the session with another session file whose
`session` header carries the target cwd: `ctx.switchSession(file)` emits `session_shutdown` for the
old session, rebinds the runtime and emits `session_start` with the new cwd, and every tool then runs
there. This build writes that header itself (one line, created exclusively, never rewriting an
existing Pi session file) and routes both directions with it:

- Writing an ODD in the primary checkout creates or reuses its workspace and moves the session there at `agent_settled`.
- `Enter` on a conversation in `/workspace` resumes it in its own workspace.
- `N` on a conversation pane starts a new conversation in the selected workspace.

Limits of this build:

- A session that starts in the primary checkout stays unbound until its first ODD write: nothing is
  created for a prompt and write-family tools are blocked. Read-only tools keep working.
- A conversation whose recorded workspace is missing gets an informational notice instead of a
  silent switch to another checkout; the workspace is restored (or one is created from an ODD
  write) on demand, and the write guard never blocks on a missing workspace.
- Integration completion is reported through a separate correlated message (`tool_result`, or the
  `gentle-agents.result` custom message for background runs) because no supported pre-delivery
  completion hook exists. Execution status and integration status are reported separately.

## Prompts in the primary checkout

A prompt typed in the primary checkout runs there: no workspace is created, nothing is held and the
session is not switched. The session stays unbound, reads work, and write-family tools plus detected
bash writes (heuristic analyzer: redirections, chains, heredocs, file utilities, mutating git and
literal inline interpreter writes) are refused by the guard with a message naming the next step
unless every target path is gitignored by the checkout (an ignored path is never versioned); unknown
CLIs and commands that only download are never blocked. The first write or edit of an `odd/tasks/<slug>.md`
creates or reuses that ODD's workspace, named from the ODD at creation, and the pending move switches
the session there when the turn settles.

Isolation is advertised only when the writer lease is held and the adapter proved its interception
path. The interactive TUI path of the same mechanism is the open verification item.

## Platform limit: PID-reuse detection is Linux-only

Leases and lock files record the owner pid plus a process start marker, and an owner is considered
dead when the pid no longer exists or its start marker no longer matches. That marker is the
`starttime` field of `/proc/<pid>/stat`, so on platforms without `/proc` the marker is `null` and
liveness falls back to a plain pid check: a reused pid is then indistinguishable from the original
owner. Leases and locks stay fail-closed (a lease is only taken over after the recorded owner is
verified dead), but on non-Linux hosts a recycled pid can keep a stale lease alive until it is
released manually. Linux is the only platform where this is exercised by tests.
