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
  `"pi": { "extensions": ["./src/pi/extension.ts"] }`; TypeScript is loaded directly, so no build step is shipped.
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
| Two-pane `/workspace` TUI | supported | `ctx.ui.custom` with overlay, `registerCommand`, `registerShortcut` |
| Cross-process leases and cleanup locks | not provided | Pi provides none; this package builds them (`src/core/registry/`) |
| Native `/resume` routing | partial | Resume uses the session's recorded cwd; correct only while that directory exists |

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

1. **No first-prompt deferral.** The `input` hook can continue, transform or mark a prompt handled; it cannot hold
   one until a workspace exists, and replaying it later through `pi.sendUserMessage` cannot guarantee exactly-once
   delivery. Lazy routing therefore cannot be claimed, and the `pi-workspaces` launcher is the supported start path.
2. **No in-place cwd change.** A session records its cwd at start and cannot be rebuilt on another directory from
   inside an extension; only the SDK runtime recreates services for a new cwd. A session that starts in the primary
   checkout stays unbound and write-family tools are blocked there, and moving a conversation between workspaces
   moves its recorded state, never the process cwd.
3. **The session file format is used read-only.** Project session discovery reads Pi's JSONL session files — the
   `session` header for the id and recorded cwd, and a bounded tail for the last activity and the latest
   `session_info` name — and never writes, truncates, renames or deletes one. Pi's format is consumed, not produced:
   a file whose first line is not a `session` header is skipped with that reason, and an entry in the middle of a
   large file is deliberately not read. If Pi changes the format, discovery skips files loudly instead of guessing.

## Launcher limitation (Pi 1.10)

Lazy first-prompt routing is not supported: `input` cannot hold or defer a prompt, and a running
session cannot be rebuilt on another cwd in place (see the matrix above). The supported alternative
is the `pi-workspaces` launcher, which resolves the repository and configuration, creates or reuses
a managed root workspace, and execs Pi inside it with the remaining arguments. Limits of this build:

- Every invocation reuses the latest managed root workspace of the repository unless `--new` or
  `--name` is given; the extension cannot move an existing conversation to another workspace.
- A session that starts in the primary checkout stays unbound: nothing is created and write-family
  tools are blocked with a message pointing at the launcher. Read-only tools keep working.
- A conversation whose recorded workspace is missing gets a recovery notice instead of a silent
  switch to another checkout.
- Integration completion is reported through a separate correlated message (`tool_result`, or the
  `gentle-agents.result` custom message for background runs) because no supported pre-delivery
  completion hook exists. Execution status and integration status are reported separately.

## First-prompt interception limit

The PRD's lazy routing (create the workspace when the first prompt arrives, on exactly that turn)
is not implementable on Pi 1.10:

- The `input` hook can only continue, transform or mark a prompt handled. There is no way to hold it
  until a workspace exists, and replaying it later through `pi.sendUserMessage` cannot guarantee
  exactly-once delivery.
- A running session cannot be moved to another cwd: the session cwd is recorded at start and only
  the SDK runtime recreates services for a new cwd.

The consequence is explicit rather than silent: a session that starts in the primary checkout stays
unbound, creates nothing and has the write-family tools blocked with a message that points at the
launcher. The first prompt is therefore never executed in the primary checkout by a supported
workflow, and `pi-workspaces` is the supported alternative. Isolation is advertised only when the
writer lease is held and the adapter proved its interception path.

## Platform limit: PID-reuse detection is Linux-only

Leases and lock files record the owner pid plus a process start marker, and an owner is considered
dead when the pid no longer exists or its start marker no longer matches. That marker is the
`starttime` field of `/proc/<pid>/stat`, so on platforms without `/proc` the marker is `null` and
liveness falls back to a plain pid check: a reused pid is then indistinguishable from the original
owner. Leases and locks stay fail-closed (a lease is only taken over after the recorded owner is
verified dead), but on non-Linux hosts a recycled pid can keep a stale lease alive until it is
released manually. Linux is the only platform where this is exercised by tests.
