# Workspace missing-workspace auto-recovery and agent-facing message cleanup

Feature: `workspace-missing-autorecover`. Branch `feat/workspace-autorecover-chained-pr-fixes`, base `main` (`3ef024f`).

## Specs

- **S1** — Missing-workspace must not block and must auto-recover on demand; agent-facing messages must not carry missing-workspace warnings/alerts or human slash-command instructions. `lib/guard.ts` `MISSING_WORKSPACE_REASON` + `case "missing"` in `evaluateWriteGuard`/`evaluateBashWriteGuard` must not block; `UNKNOWN_PRIMARY_BRANCH_REASON` and `MANAGED_NO_LEASE_REASON` wording must not point the agent at `/workspace-status` or `/workspace`. User: "Remove missing-workspace block/alerts and human slash-command instructions from agent-facing messages, auto-recover on demand … MISSING_WORKSPACE_REASON + case "missing" in evaluateWriteGuard/evaluateBashWriteGuard must NOT block; drop/change UNKNOWN_PRIMARY_BRANCH_REASON and MANAGED_NO_LEASE_REASON wording (/workspace-status, /workspace)."
- **S2** — Notices and prompts emitted to the agent must not warn/block on missing workspace nor name `/workspace-status`: `lib/runtime.ts` `missingNotice` (startup/resume warning) must not warn/block; audit `primaryNotice`/`unmanagedNotice`/`blockedWritesMessage`; `lib/bootstrap.ts` `noticeFor` missing/lease notices; `lib/prompt/blocks.ts` degraded prompt. User: "lib/runtime.ts missingNotice (startup/resume warning) should not warn/block; audit primaryNotice/unmanagedNotice/blockedWritesMessage. lib/bootstrap.ts noticeFor missing/lease notices; lib/prompt/blocks.ts degraded prompt (/workspace-status)."
- **S3** — Session routing and ODD routing auto-recover instead of blocking: `lib/session/route.ts` blocked messages must not tell the agent to restore from `/workspace`; `lib/odd-route.ts` `routeOddWrite` with binding `missing` and a write under `odd/tasks` creates or reuses a workspace automatically (same as primary), and restores an archived/missing associated workspace on demand when the agent tries to work there; `unavailableReason`/lease messages drop `/workspace` instructions. User: "lib/session/route.ts blocked messages with restore from /workspace; lib/odd-route.ts routeOddWrite currently only handles binding primary/managed and returns undefined for binding "missing" -> guard blocks; make missing binding with odd/tasks write under primary create/reuse a workspace automatically (like primary), and restore archived/missing associated workspace on demand if agent tries to work there; remove unavailableReason/lease messages' /workspace instructions."
- **S4** — TUI-only `/workspace` wording is allowed to stay. User: "TUI-only /workspace wording is fine."
- **S5** — Tests: workspace tests (guard/runtime/odd-route/hidden/prompt) updated/added to cover the new non-blocking, auto-recovery behavior and agent-facing message wording; no agent-facing text still instructs `/workspace` or `/workspace-status`. User: "plus workspace tests (guard/runtime/odd-route/hidden/prompt)."

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Guard/runtime/bootstrap/prompt/session: stop blocking on missing workspace, remove agent-facing `/workspace*` instructions, adjust guard reasons | S1, S2, S4 | inline | |
| T2 | `routeOddWrite` auto-create/reuse workspace for missing binding on `odd/tasks` writes and restore archived/missing associated workspace on demand | S1, S3 | inline | |
| T3 | Update/add workspace tests (guard, odd-route, hidden skills, prompt, restore/session) | S5 | inline | |

## Log

- **L1** (user handoff): "1) Remove missing-workspace block/alerts and human slash-command instructions from agent-facing messages, auto-recover on demand:
- lib/guard.ts: MISSING_WORKSPACE_REASON + case "missing" in evaluateWriteGuard/evaluateBashWriteGuard must NOT block; drop/change UNKNOWN_PRIMARY_BRANCH_REASON and MANAGED_NO_LEASE_REASON wording (/workspace-status, /workspace).
- lib/runtime.ts missingNotice (startup/resume warning) should not warn/block; audit primaryNotice/unmanagedNotice/blockedWritesMessage.
- lib/bootstrap.ts noticeFor missing/lease notices; lib/prompt/blocks.ts degraded prompt (/workspace-status).
- lib/session/route.ts blocked messages with restore from /workspace; lib/odd-route.ts routeOddWrite currently only handles binding primary/managed and returns undefined for binding "missing" -> guard blocks; make missing binding with odd/tasks write under primary create/reuse a workspace automatically (like primary), and restore archived/missing associated workspace on demand if agent tries to work there; remove unavailableReason/lease messages' /workspace instructions.
- TUI-only /workspace wording is fine."
- **L2** (user): "Start a new ODD/worktree here and implement ALL fixes below; user asked for real verification before delivery."
