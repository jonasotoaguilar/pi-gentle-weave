---
title: Architecture — module map and invariants
owner: TBD
sources:
  - extensions/**
  - lib/**
  - package.json
  - tests/architecture.test.ts
verified: 71b6a7c
status: current
---

# Architecture

pi-gentle-weave is a Pi extension. It keeps the primary checkout protected, runs
write-capable and verification agents in private Git worktrees, reconciles their results back
into a parent workspace, governs skills, enforces comment standards and publishes PRs. Delegation
stays with the existing tool (Gentle Shell); this package owns the workspace lifecycle and the
workflow around it. Every entry refuses to load without gentle-pi (`lib/gentle-pi-requirement.ts`).

## Package layout: four extension entries and one `lib/`

The package declares four Pi entry points in `package.json` (`pi.extensions`):
`extensions/pi-workspaces.ts` (hooks, guard, delegation, `/workspace`, `/workspace-status`,
`/skills`, `/content-quality`), `extensions/files.ts` (`/files`, `alt+p`, internal candidate target
open), `extensions/odd.ts` (`/odd`, `alt+o`, ODD session association) and
`extensions/chained-pr.ts` (`pr_publish`, commit and `gh pr create` guards, `/pr-strategy`). All shared logic lives in one `lib/` directory holding
every module in its own subfolder.

```mermaid
flowchart LR
  subgraph entries["extensions/"]
    W[pi-workspaces.ts]
    F[files.ts]
    O[odd.ts]
    C[chained-pr.ts]
  end
  W --> surfaces["/workspace · /workspace-status · /skills · /content-quality"]
  W --> wiring[hooks, write guard, delegation and routing]
  F --> filesCmd["/files (alt+p)"]
  O --> oddCmd["/odd (alt+o)"]
  C --> prCmd["pr_publish · commit and gh pr create guards · /pr-strategy"]
  W --> lib["lib/: pure modules, never importing Pi"]
  F --> lib
  O --> lib
  C --> lib
```

There is no `src/`, no `core/` versus `pi/` split and no
directory named after the host inside a host plugin. The pure modules are Pi-independent TypeScript
(Node >= 22.19, `node:sqlite`, the Git CLI) and never import Pi; `tests/architecture.test.ts` enforces
that rule over the module directories instead of encoding it in the directory names. The files in
`lib/` that do touch the Pi extension API are the host-facing ones (`api.ts`, `bootstrap.ts`,
`bash-writes.ts`, `commands.ts`, `config-host.ts`, `delegation.ts`, `discovery.ts`, `guard.ts`, `manager.ts`,
`prompt-host.ts`, `restore.ts`, `routing.ts`, `runtime.ts`, `tool-reconcile.ts`, `tui/`), and a
Pi-facing file whose name would collide with a module folder takes the `-host` suffix
(`lib/config-host.ts` next to `lib/config.ts`, `lib/cleanup-host.ts` next to `lib/cleanup/`).

The package ships no launcher and no `bin`: routing happens inside the extension, when an ODD
write creates or reuses its workspace and moves the session at `agent_settled`.

| Module | Responsibility |
|---|---|
| `lib/types.ts`, `lib/ids.ts`, `lib/config.ts` | Domain records, opaque ids, configuration shape and defaults |
| `lib/git/` | Git runner, repository identity, worktree listing, snapshot, changeset, index-free three-way merge |
| `lib/registry/` | SQLite registry, operation journal, cross-process locks, writer leases with fencing |
| `lib/lifecycle/` | Create/ODD worktree/adopt/external/sub-workspace, recovery, transitions, blockers, rename/relocate pending moves, restore, removal/child-removal |
| `lib/session/` | Session routing, first ODD binding, one-time session identity, conversation moves, restoration of an archived workspace (`restoreArchivedWorkspace`) and discovery/import of existing Pi sessions (`discoverProjectSessions`) |
| `lib/odd/` | ODD task-file parsing, progress and ODD event classification |
| `lib/naming/` | Slugs, display names, branch names and the workspace directory layout |
| `lib/reconcile/` | Journaled three-way integration, safe points, publication, conflict recovery, notifications |
| `lib/provision/` | Provisioning allowlists, private dependency copies, entry-symlink reuse and automatic clone/private fallback |
| `lib/hooks/` | User hook runner with timeout, bounded output and repository-script trust |
| `lib/indexadapter/` | Optional code-index adapter contract and preparation policy |
| `lib/cleanup/` | Scoped cleanup of root and delegated worktrees: preview/execute, clean/force, live-session guards, archived sessions, size measurement |
| `lib/merge-cycle.ts` | Shared fetch/fast-forward/auto-close cycle for merged finished root workspaces |
| `lib/adapter/` | Delegation-adapter contract, Gentle Shell capabilities, interception, correlation, continuation |
| `lib/roles/` | Role classification from declared metadata and role policy resolution |
| `lib/prompt/` | Stable prompt blocks and additive composition |
| `lib/diagnostics/` | Pure diagnostic report and its stable text rendering |
| `lib/observability/` | Opt-in, bounded, rotating and payload-free debug log (`createDebugLog`) |
| `lib/content-quality/` | Content Quality module: rule catalog and profile, lexical-scanner comment/docstring extraction and surface classification, 10 rule-bound detectors, suppression state, catalog-rendered feedback composer and cwd-confined fs deps |
| `lib/` (host-facing files) | Runtime binding, write guard, delegation interception, `candidate_changes`, commands, `/workspace` TUI, prompt injection |
| `lib/tui/` | `/workspace` manager: data loader, pure view, key handling, actions, readiness/tag helpers |
| `lib/files/` | `/files` picker: scope view/detail, file orders/fuzzy query, preview, insertion formatting |
| `lib/odd-panel/` | `/odd` reader: discovery/grouping/listing, generated view, markdown renderer, session/auto-identity helpers |
| `lib/agent-status.ts` | Reads Gentle Shell per-session heartbeat files for panel glyphs and live-session guards |
| `extensions/pi-workspaces.ts`, `extensions/files.ts`, `extensions/odd.ts` | The three Pi extension entry points; `pi-workspaces.ts` installs hooks, commands, shortcuts and delegation/tool surfaces |

`lib/diagnostics/index.ts` builds a structured report from injected state (no I/O of its own)
and renders it as `key: value` lines. `/workspace-status` prints that report, through
`diagnosticsLines` in `lib/manager.ts`.

A closed/archived workspace is restored with `Enter` on its closed row (after a short confirmation),
which calls `lib/restore.ts`; the Pi bootstrap calls
`discoverProjectSessions` once on `session_start` (`lib/discovery.ts`), resolving the Pi session
directory from the current session file, `PI_CODING_AGENT_SESSION_DIR` or the `sessionDir` setting, in
that order. A session that never started (header-only or notice-only, with no user message and no
name) is never imported or listed, existing rows that prove unstarted are pruned, and a known
session's real activity comes from Pi's entry timestamps (`lib/session/title.ts`); the panel
registers the active conversation on its first user turn (`lib/session/register.ts`). A missing or
unreadable session directory degrades to a quiet skip that only the `/workspace` panel reports it on `V`.

`relocateWorkspace` records the intended move as `pendingMove` when `relocation.deferred` is true.
Startup reconciliation (`reconcileOnStartup`, called by the Pi bootstrap) applies every
recorded move whose prerequisites still hold, through the locked entry point it already holds the
repository lock for; `applyPendingMoves` is the public entry point that takes that lock itself, so a
caller that is not already reconciling can apply the recorded moves at its own safe boundary. Either
way a workspace that fails a prerequisite keeps its path and its `pendingMove`, and a second run is a
no-op. The Pi bootstrap and reconciliation are the only callers today; no command or TUI action
triggers a move on demand.

## Durable state layout

Nothing durable lives in the tracked working tree.

| Path | Contents |
|---|---|
| `<stateDir>/registry.db` | SQLite registry: `repositories`, `workspaces`, `sessions`, `session_workspaces`, `snapshots`, `delegations` (with `task_label`), `integrations`, `leases`, `lease_fences`, `journal` (schema version 4) |
| `<stateDir>/locks/repo-<repositoryId>.lock` | Cross-process repository lock |
| `<stateDir>/locks/parent-<workspaceId>.lock` | Cross-process parent-workspace lock |
| `<stateDir>/debug.log` | Opt-in (`debug: true`) lifecycle event log; one line per event, capped at 64 KiB |
| `<stateDir>/debug.log.1` | The one rotated generation kept when `debug.log` would exceed its cap |
| `<commonDir>/pi-workspaces/repo-id` | Stable repository identity, derived from the Git common directory only |
| `<gitAdminDir>/pi-workspaces/workspace-id` | Workspace identity marker of one worktree |
| `refs/pi-workspaces/snapshots/<snapshotId>` | Commit pinning a captured snapshot tree |
| `refs/pi-workspaces/changesets/<changesetId>` | Commit pinning a captured changeset result |

`<stateDir>` defaults to `~/.pi/workspaces` and is overridden by `PI_WORKSPACES_STATE_DIR`. Lock
files record the owner pid, a process start marker and an acquisition token. The debug log lives
beside the registry, is opened only when `config.debug` is on (off means no file and no directory is
touched), keeps at most two files of 64 KiB each by renaming `debug.log` to `debug.log.1` instead of
growing, and swallows a write failure so diagnostics never fail the operation they instrument
(`lib/observability/index.ts`, `tests/core/observability/debug-log.test.ts`).

### Journal operations

The `journal` table records an operation before its side effects and closes it after, so an
interrupted run is recoverable. The operations are `workspace_create`, `workspace_child_create`,
`workspace_adopt`, `workspace_rename`, `workspace_relocate` (also written by every applied pending
move), `workspace_external_move`, `workspace_suspend`, `workspace_resume`, `workspace_tombstone`,
`workspace_remove`, `workspace_reconcile`, `workspace_cleanup` and `workspace_restore` (scoped to
`workspace:<id>`).

A deferred move is applied only after its prerequisites are re-checked, and every applied move is
journalled by the relocation itself, so repeating `applyPendingMoves` is safe: a second run is a
no-op and a refused workspace keeps its `pendingMove`.

Session import is deliberately not a journal operation. `discoverProjectSessions` validates the
whole batch before its first write and, if a write still fails, removes what the batch created
through `registry.sessions.removeMany(ids)`, which deletes the added sessions together with their
associations in one transaction (`tests/core/session/discover.test.ts`,
`tests/core/registry/registry.test.ts`).

Workspace directories (`<parent>` is the directory that contains the primary checkout):

| Kind | Path |
|---|---|
| Root (manual name or ODD slug) | `<parent>/.pi-worktrees/<project>/<slug>-<short-id>` |
| Worker child | `<parent>/.pi-worktrees/<project>/.workers/<id>` |

## Invariants

Every invariant below is enforced in code and covered by a test.

**Never write the primary checkout.** Workspaces are created with `git worktree add`; snapshots and
changesets use a temporary `GIT_INDEX_FILE`, so a workspace index, `HEAD`, branch, stash and
working files are never modified (`tests/core/git/snapshot.test.ts`,
`tests/core/git/changeset.test.ts`). In the primary session the write guard blocks the write-family
tools only inside the primary checkout for versioned targets (never in worktrees, and never for
delegated child sessions) and leaves read-only tools working (`tests/pi/guard.test.ts`); the
heuristic bash analyzer (`lib/bash-writes.ts`) applies the same refusal to detected shell writes
into protected roots while leaving reads, unknown CLIs and downloads alone
(`tests/core/bash-writes.test.ts`); branch facts come from `lib/git/branch-state.ts`, which reads
`.git/HEAD` per call and caches only the principal branch so branch-dependent protection follows
external switches without Git subprocess probes (`tests/core/git/branch-state.test.ts`,
`tests/pi/branch-detector.test.ts`); target paths that Git ignores are never versioned, so an
all-gitignored write is allowed while tracked and untracked non-ignored paths stay blocked
(`tests/pi/guard-ignored.test.ts`). A session that starts
there creates no workspace (`tests/pi/session-start.test.ts`).

**No worker commits.** Reconciliation merges the worker delta, stages the candidate and publishes
the content; `HEAD` never moves and the parent reviews and commits
(`tests/core/reconcile/integration.test.ts`). Nothing is committed on the workspace branch on the
worker's behalf.

**Fail closed.** Unknown identity, ownership or runtime state blocks the operation instead of
guessing: a delegated worktree whose work state cannot be observed is never offered for cleanup
(`tests/core/cleanup/preview.test.ts`), a lock whose owner cannot be verified is never
reclaimed (`tests/core/registry/locks.test.ts`), repository-provided hooks do not run without
explicit trust (`tests/core/hooks/hooks.test.ts`) and an adoption of an unidentified checkout is
refused (`tests/core/lifecycle/reconcile.test.ts`).

**Session files are never deleted.** Scoped cleanup removes settled delegated worktrees only and
touches no conversation file; the registry removes session rows only when they prove a conversation
was never started or a routed switch was abandoned (`tests/core/session/discover.test.ts`).

**One active writer per workspace.** A writer lease is fenced by a monotonic generation: a second
live owner is refused, no automatic panel takeover is offered (the detail shows a compact warning
icon, candidate/integrated decisions are refused while another session is active, and resume `Enter`
is hidden/silent), and a stale generation cannot act (`tests/core/registry/leases.test.ts`). The Pi
layer blocks writes when the session does not hold the lease (`tests/pi/guard.test.ts`).

**A workspace a person created is never removed automatically.** Cleanup covers settled delegated
worktrees only, and what it enumerates derives from the durable registry, never from a name, a
prefix or a location
(`tests/core/cleanup/preview.test.ts`, `tests/fixtures/end-to-end.test.ts`).

**A failed session import leaves the registry unchanged.** Every session in a batch is validated
before the first write, and a write that still fails rolls the whole batch back through
`registry.sessions.removeMany`, which deletes the added sessions and their associations in one
transaction; an existing session record is never overwritten or reordered and a duplicate is
reported as a collision (`tests/core/session/discover.test.ts`).

**Restore never falls back to another revision.** `restoreArchivedWorkspace` revives an archived
workspace from its recorded recovery revision (or the branch its tombstone recorded) and never from
the latest main; a revision that no longer exists, a preserved branch that no longer contains it, a
foreign directory or uncommitted work is refused instead of restored over
(`tests/core/session/restore.test.ts`). The operation is journalled as `workspace_restore`, a second
call is idempotent, and nothing is deleted.

**The debug log never records payloads or file contents.** Only the documented fields are accepted,
anything else a caller passes is dropped, values are collapsed to one line and truncated, a single
line can never exceed the file cap, and the file rotates instead of growing. File contents, diffs,
hook commands, credentials and request bodies never reach it (`tests/core/observability/debug-log.test.ts`,
`tests/core/lifecycle/debug-log.test.ts`).

## End-to-end path

The integration test in `tests/fixtures/end-to-end.test.ts` exercises the path the current code
supports: create a managed root workspace, capture a snapshot, capture a worker changeset,
reconcile it into the primary checkout, then preview the scoped cleanup. It asserts the final
contents, that the parent index only gains the integrated paths, that `HEAD` never moves and that
the preview removes nothing. `docs/testing.md` records which PRD section 13 gates are covered by
tests today.
