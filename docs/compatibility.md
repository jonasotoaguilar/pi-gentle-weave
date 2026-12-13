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
| Hold and defer the first prompt | **partial** | `input` can only continue, transform or mark handled; there is no defer. Replaying through `pi.sendUserMessage` risks ambiguous delivery, which the PRD forbids |
| Exactly-once first-prompt routing | **unsupported as specified** | No transactional hand-off primitive |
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
| ODD progress parsing | unsupported upstream | No exported parser; ODD files are `odd/tasks/<feature>.md` with a Markdown task table and must be parsed here |
| Two-pane `/workspace` TUI | supported | `ctx.ui.custom` with overlay, `registerCommand`, `registerShortcut`; rows are grouped by project (current first and expanded, others collapsed) with ODD rows first inside a project, and each row's state glyph (`● ◐ ○ ×`) comes from Gentle Shell's `agent-status/*.json` files matched by cwd realpath (stale or missing reads `idle`). `Enter` on a row whose lease holder reports `idle` offers takeover: a dead owner's lease is released through the registry lease API, a live owner's is refused with the exact command a human must run |
| Cross-process leases and cleanup locks | not provided | Pi provides none; this package builds them (`lib/registry/`) |
| Native `/resume` routing | partial | Resume uses the session's recorded cwd; correct only while that directory exists |
| `/resume` list scope | Pi limitation | A routed conversation lives in its workspace's own cwd group, so `/resume` shows it under that folder or under the `All` scope (Tab), threaded below the session it continued; the primary checkout's `Current Folder` list does not include it |

## Open runtime questions

- Load order between this extension and Gentle Shell.
- Whether `message_end` can enrich a held `gentle-agents.result` before the model sees it.
- Whether `pi.sendUserMessage` from inside an `input` handler is reliable.
- Whether child Pi processes inherit this extension's path.

## Consequences for the design

The first-prompt and cwd-rebuild gaps mean lazy provisioning cannot be claimed as specified. Per the PRD, validate a
supported alternative (for example eager provisional creation with safe unused cleanup) and never fall back silently
to the primary checkout.

## Pi 1.10 limits this build works within

Three upstream limits shape the current design. They are properties of Pi 1.10, not temporary gaps in this
repository, and the code depends on them rather than working around them.

1. **First-prompt deferral needs two surfaces, and both exist.** The `input` hook can hold a prompt by returning
   `{action:"handled"}`, but its context has no `switchSession`. A command handler does have one, and
   `pi.sendUserMessage("/workspace __route <nonce>", { expandPromptTemplates: true })` reaches it from the `input`
   handler. Routing therefore holds the prompt, creates and provisions the workspace, takes its writer lease, writes
   the routed session file, switches, and delivers the prompt once inside `withSession` (verified against Pi 1.10 in
   RPC mode; the interactive TUI path is the open item tracked in `docs/testing.md`). There is no launcher: the
   package ships no `bin` and no CLI entry point.
2. **No in-place cwd change.** A session records its cwd at start and cannot be rebuilt on another directory from
   inside an extension; only the SDK runtime recreates services for a new cwd. A session that starts in the primary
   checkout stays unbound and write-family tools are blocked there, and moving a conversation between workspaces
   moves its recorded state, never the process cwd.
3. **The session file format is used read-only.** Project session discovery reads Pi's JSONL session files — the
   `session` header for the id and recorded cwd, and a bounded tail for the last activity and the latest
   `session_info` name — and never writes, truncates, renames or deletes one. Pi's format is consumed, not produced:
   a file whose first line is not a `session` header is skipped with that reason, and an entry in the middle of a
   large file is deliberately not read. If Pi changes the format, discovery skips files loudly instead of guessing.

## Session replacement is the routing mechanism (Pi 1.10)

A session cannot be rebuilt on another cwd in place, and an extension cannot change a running
session's directory. What Pi does support is replacing the session with another session file whose
`session` header carries the target cwd: `ctx.switchSession(file)` emits `session_shutdown` for the
old session, rebinds the runtime and emits `session_start` with the new cwd, and every tool then runs
there. This build writes that header itself (one line, created exclusively, never rewriting an
existing Pi session file) and routes both directions with it:

- A first prompt typed in the primary checkout is held and routed into a new provisioned workspace.
- `Enter` on a conversation in `/workspace` resumes it in its own workspace.
- `N` on a conversation pane starts a new conversation in the selected workspace.

Limits of this build:

- A session that starts in the primary checkout stays unbound until its first prompt: nothing is
  created and write-family tools are blocked. Read-only tools keep working.
- A conversation whose recorded workspace is missing gets a recovery notice instead of a silent
  switch to another checkout.
- Integration completion is reported through a separate correlated message (`tool_result`, or the
  `gentle-agents.result` custom message for background runs) because no supported pre-delivery
  completion hook exists. Execution status and integration status are reported separately.

## First-prompt interception

The first prompt of a session that starts in the primary checkout is intercepted, not executed there:

- The `input` hook returns `{action:"handled"}` and the prompt is held in a single-flight slot.
- The route runs in the internal `/workspace __route <nonce>` command, which is the only surface
  with `switchSession`; a stale or unknown nonce opens the panel instead of routing.
- The route creates and provisions a provisional workspace, takes its writer lease for the session
  id the routed file will carry, writes that file, records the association and switches.
- The prompt is delivered once inside `withSession`. A failure before delivery releases everything
  and says the prompt was not sent; a failure during or after delivery is reported as uncertain and
  is never replayed.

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
