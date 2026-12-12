# workspace-reconcile — close the tasks PR #3 left open and deliver them

Phase 5, branched from `main` at 4cb5dde (merge of PR #3, `feat/first-prompt-routing`).
The behavior requirements are S10–S26 of `odd/tasks/first-prompt-routing.md`; that §Specs is
authoritative and is not restated here. This document holds the plan, the route and the evidence.

## Specs

- S27: User, verbatim — "implementa todo lo pendiente, avisame cuando ya este todo listo y mergeado, yo me ire a dormir" — implement every open task listed in `odd/tasks/first-prompt-routing.md` §Tasks, verify them, deliver them (push, pull request, merge into `main`), and notify once at the end without pausing for confirmation along the way.
- S28: Requirements per task are the `S#` that task's row links in `odd/tasks/first-prompt-routing.md`; where the two documents seem to differ, those specs decide behavior.
- S29: Delivery stops at `main`: nothing is tagged, published or released (S4 of `odd/tasks/pi-workspaces.md` still holds; the trusted publisher is not configured).
- S30: The unclosed documentation debt is closed with the same change: `odd/tasks/prd-gaps.md` G6/G7 are reconciled, `docs/testing.md` lists what is covered and what is not, and no versioned file claims a capability the code does not have.

## Tasks

| ID | Specs | Work | Route | Status |
|---|---|---|---|---|
| W1 | S10, S16, S17 | B2p — wire the runtime: on a succeeded worker, capture its changeset from the worker worktree and retain it; the notification names the changed files, the retained path and `workspace_reconcile`; delete the child's private snapshot ref whenever the child is removed | worker | done before this phase — `src/pi/delegation.ts` (`retainCompletion`, `correlateCompletion`) is wired in `src/pi/extension.ts:177,193` and covered by `tests/pi/completion-retain.test.ts`; the stale `todo` row in `odd/tasks/first-prompt-routing.md` is corrected here |
| W2 | S12, S15, S16 | B3 — done — register `workspace_reconcile({ action: "inspect" \| "integrate" \| "discard", id })`, root parent only; `integrate` applies at a safe boundary, never commits, removes the worker worktree after durable success; `discard` removes it too | worker | done — `src/pi/tool-reconcile.ts`, `tests/pi/tool-reconcile.test.ts` (6 tests), commit 5c85ed6 |
| W3 | S12 | B4 — `/workspace` panel group for pending integrations with integrate and discard keys | worker | done — `src/pi/tui/{types,loader,view,component,actions}.ts`, `registry.integrations.listUndecided`, `tests/pi/tui/integrations.test.ts` (4 tests), commit 0ff8664 |
| W4 | S14, S14b | B5 — cleanup cascades from a removed workspace or session to its subagent worktrees, removes orphans and fails closed on unintegrated work; the preview and confirmation break the removal down by role, cascade vs orphan, parent and size | worker | todo |
| W5 | S4, S5, S6 | A5 — `/workspace` actions switch the session (new workspace, move conversation, resume, new conversation); status and restore fold into the panel; `/workspace` is the only command | worker | partial — resume and new-conversation switch implemented (`startConversationInWorkspace`, `resumeConversation`, panel hands the request to the command after the overlay closes); folding `/workspace-new`, `/workspace-restore` and `/workspace-cleanup` into the panel is still open |
| W6 | S22 | B2e — continuing a retained worker resumes the same child worktree and the next completion supersedes the retained changeset (one pending record per delegation) | worker | todo |
| W7 | S25 | R1 — restructure to `extensions/<plugin>.ts` plus a single `lib/` with one subfolder per module, remove the launcher (`src/cli`, `tests/cli`, the `bin` field, README and docs references), one commit of renames and import rewrites with no behavior change, plus the architecture import-rule test | worker | todo |
| W8 | S13, S9, S30 | B6 + A6 — amend PRD 7, 8 and 4.5.1, `docs/architecture.md`, `docs/testing.md`, `docs/compatibility.md`, README and `odd/tasks/prd-gaps.md` G6/G7 | worker | todo |
| W9 | S7, S27 | Independent verification of the high-risk items this phase touches (deletion of worktrees and refs, the reconcile tool's write path, the session switch) | verify | todo |
| W10 | S27, S29 | Delivery: push the branch, open the pull request, merge it, confirm the merge's checks | inline | todo |

## Log

- L1: "implementa todo lo pendiente, avisame cuando ya este todo listo y mergeado, yo me ire a dormir"
- L2: decision on resumption — the open tasks are the ones `odd/tasks/first-prompt-routing.md` §Tasks still marks `todo` (A5, A6, B2p, B2e, B3, B4, B5, R1, B6) plus independent verification; PR #3 is already merged at 4cb5dde and the branch was cut from it.
