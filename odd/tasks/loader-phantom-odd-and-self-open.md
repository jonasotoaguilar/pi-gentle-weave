# Loader phantom ODD rows and self-heartbeat open state

## Specs

- **S1** — The current session's own agent-status heartbeat never marks its own non-current rows `open`/warning: the `open` alive check in `lib/tui/loader.ts` excludes entries whose `sessionId` is the current session's, for primary, unmanaged and managed rows alike. Other sessions' live entries still open a row, an entry with `sessionId: null` counts as another live entry, and the current session's live state still shows on its session row/detail.
- **S2** — A registered ODD path with no readable document anywhere (worktree file, kept-branch `git show <branch>:<path>`, or primary checkout file) is dropped: never a standalone phantom `tasks unknown` row pointing at a nonexistent file. If a workspace had registered ODD paths and none resolve to readable content, it emits no rows at all (no fallback to the no-ODD row); if some resolve, only those expand. A readable zero-task document is not a phantom (`0/0`, finished). Closed-workspace branch/primary fallbacks still list; a workspace with zero registered ODD paths keeps its normal single row; open-workspace scanned documents are unaffected.
- **S3** — One detector parity: the Workspaces loader/detail progress comes from the shared parse/counter (`oddTaskCounterForContent`/`parseOddTaskFile`/`progressAllTasksDone`) as `/odd`, with no duplicate parsing logic; row/detail progress equals the `/odd` counter for a readable pending-task doc (`0/1`) and a readable zero-task doc (`0/0` finished).
- **S4** — Docs (`docs/features/workspace-panels/README.md`, `docs/design.md`) briefly record the self-heartbeat exclusion and dropped phantom rows; focused tests, typecheck and lint pass.

## Tasks

- T1 [x] S1-S4 — Self-heartbeat exclusion, phantom ODD drop, detector parity test, docs + verification — Route: worker. Commit: `4adc8da`

## Log

- **L1**: Spec reconstructed from the delegating handoff (S1–S4) when this file was absent from the worktree; behavior and tests implement exactly those criteria.
