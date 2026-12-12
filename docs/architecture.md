# Architecture

pi-workspaces is a Pi extension plus a launcher. It keeps the primary checkout protected, runs
write-capable and verification agents in private Git worktrees, and reconciles their results back
into a parent workspace. Delegation stays with the existing tool (Gentle Shell); this package owns
the workspace lifecycle.

## Two layers: core and Pi

`src/core/` is Pi-independent TypeScript (Node >= 22.19, `node:sqlite`, the Git CLI). It never
imports Pi. `src/pi/` is the only place that touches the Pi extension API, and `src/cli/launch.ts`
is the launcher that starts Pi inside a managed workspace.

| Module | Responsibility |
|---|---|
| `src/core/types.ts`, `src/core/ids.ts`, `src/core/config.ts` | Domain records, opaque ids, configuration shape and defaults |
| `src/core/git/` | Git runner, repository identity, worktree listing, snapshot, changeset, index-free three-way merge |
| `src/core/registry/` | SQLite registry, operation journal, cross-process locks, writer leases with fencing |
| `src/core/lifecycle/` | Create, discover/adopt, recover, suspend, rename, relocate, archive and remove workspaces |
| `src/core/session/` | Session routing, first ODD binding, one-time session identity, conversation moves |
| `src/core/odd/` | ODD task-file parsing, progress and ODD event classification |
| `src/core/naming/` | Slugs, display names, branch names and the workspace directory layout |
| `src/core/reconcile/` | Journaled three-way integration, safe points, publication, conflict recovery, notifications |
| `src/core/provision/` | Provisioning allowlists, private dependency copies and reuse strategies |
| `src/core/hooks/` | User hook runner with timeout, bounded output and repository-script trust |
| `src/core/indexadapter/` | Optional code-index adapter contract and preparation policy |
| `src/core/cleanup/` | Scoped provisional cleanup: preview, execute, archived sessions, size measurement |
| `src/core/adapter/` | Delegation-adapter contract, Gentle Shell capabilities, interception, correlation, continuation |
| `src/core/roles/` | Role classification from declared metadata and role policy resolution |
| `src/core/prompt/` | Stable prompt blocks and additive composition |
| `src/core/diagnostics/` | Pure diagnostic report and its stable text rendering |
| `src/pi/` | Runtime binding, write guard, delegation interception, commands, `/workspace` TUI, prompt injection |
| `src/cli/launch.ts` | `pi-workspaces` launcher: resolve repository, create or reuse a workspace, exec Pi in it |

`src/core/diagnostics/index.ts` builds a structured report from injected state (no I/O of its own)
and renders it as `key: value` lines. `/workspace-status` currently renders its own summary through
`src/pi/commands.ts`; wiring it to the core report is not done yet.

## Durable state layout

Nothing durable lives in the tracked working tree.

| Path | Contents |
|---|---|
| `<stateDir>/registry.db` | SQLite registry: `repositories`, `workspaces`, `sessions`, `session_workspaces`, `snapshots`, `delegations`, `integrations`, `leases`, `lease_fences`, `journal` (schema version 1) |
| `<stateDir>/locks/repo-<repositoryId>.lock` | Cross-process repository lock |
| `<stateDir>/locks/parent-<workspaceId>.lock` | Cross-process parent-workspace lock |
| `<commonDir>/pi-workspaces/repo-id` | Stable repository identity, derived from the Git common directory only |
| `<gitAdminDir>/pi-workspaces/workspace-id` | Workspace identity marker of one worktree |
| `refs/pi-workspaces/snapshots/<snapshotId>` | Commit pinning a captured snapshot tree |
| `refs/pi-workspaces/changesets/<changesetId>` | Commit pinning a captured changeset result |

`<stateDir>` defaults to `~/.pi/workspaces` and is overridden by `PI_WORKSPACES_STATE_DIR`. Lock
files record the owner pid, a process start marker and an acquisition token.

Workspace directories (`<parent>` is the directory that contains the primary checkout):

| Kind | Path |
|---|---|
| Provisional root | `<parent>/.pi-worktrees/<project>-<short-id>` |
| Identified root | `<parent>/<project>-worktrees/<slug>-<short-id>` |
| Worker / verify child | `<parent>/.pi-worktrees/.children/<project>-<id>` |

## Invariants

Every invariant below is enforced in code and covered by a test.

**Never write the primary checkout.** Workspaces are created with `git worktree add`; snapshots and
changesets use a temporary `GIT_INDEX_FILE`, so a workspace index, `HEAD`, branch, stash and
working files are never modified (`tests/core/git/snapshot.test.ts`,
`tests/core/git/changeset.test.ts`). In the primary checkout the write guard blocks the write-family
tools and leaves read-only tools working (`tests/pi/guard.test.ts`), and a session that starts there
creates no workspace (`tests/pi/session-start.test.ts`).

**No worker commits.** Reconciliation merges the worker delta, stages the candidate and publishes
the content; `HEAD` never moves and the parent reviews and commits
(`tests/core/reconcile/integration.test.ts`). Nothing is committed on the workspace branch on the
worker's behalf.

**Fail closed.** Unknown identity, ownership or runtime state blocks the operation instead of
guessing: a workspace whose work state cannot be observed is never offered for cleanup
(`tests/core/lifecycle/eligibility.test.ts`), a lock whose owner cannot be verified is never
reclaimed (`tests/core/registry/locks.test.ts`), repository-provided hooks do not run without
explicit trust (`tests/core/hooks/hooks.test.ts`) and an adoption of an unidentified checkout is
refused (`tests/core/lifecycle/reconcile.test.ts`).

**Sessions are never deleted.** Scoped cleanup removes provisional workspace directories and
reports a session deletion count that is always zero (`tests/core/cleanup/execute.test.ts`); the
registry exposes no session deletion at all.

**One active writer per workspace.** A writer lease is fenced by a monotonic generation: a second
live owner is refused, a takeover only happens after the previous owner is verified dead, and a
stale generation cannot act (`tests/core/registry/leases.test.ts`). The Pi layer blocks writes when
the session does not hold the lease (`tests/pi/guard.test.ts`).

**Manual and external workspaces are never removed automatically.** Cleanup eligibility derives
from the durable registry, never from a name, a prefix or a location
(`tests/core/cleanup/preview.test.ts`, `tests/fixtures/end-to-end.test.ts`).

## End-to-end path

The integration test in `tests/fixtures/end-to-end.test.ts` exercises the path the current code
supports: create a managed root workspace, capture a snapshot, capture a worker changeset,
reconcile it into the primary checkout, then preview the scoped cleanup. It asserts the final
contents, that the parent index only gains the integrated paths, that `HEAD` never moves and that
the preview removes nothing. `docs/testing.md` records which PRD section 13 gates are covered by
tests today.
