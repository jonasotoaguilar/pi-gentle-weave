# Shared ODD task counter between `/odd` and the Workspaces panel

Feature: `odd-task-counter-shared`. Branch `skills-panel-ux-pass` (delivered alongside the skills UX pass), base `main` (`0ec42ee`).

## Specs

- **S1** — The ODD task counter (`x/n`) comes from one shared component/function used by both the `/odd` panel header and the Workspaces panel detail; no duplicated parse-and-format logic in each panel. For the same document/budget, both panels display the same string: `done/total` when the Tasks structure parses, `0/0` for a valid empty table, `unknown` when it cannot be determined. User: "[Image#6] [Image#7] me sale unkonow y nose porqe si odd sale task 1, no entiendo esta falta de consistencia, en teoria el contador para sus odd taks x/n deberia usar el mismo ambos, mismo componente, no duplciar logica"
- **S2** — The shared counter replaces the current split behavior where `/odd` maps an unavailable Tasks parse to `0/0` while the Workspaces panel maps it to `unknown`; both now report `unknown` for an unavailable parse and share one formatter. The Workspaces panel keeps resolving the ODD document for closed worktrees the same way as before (worktree file, then kept branch, then primary checkout). User: "en teoria el contador para sus odd taks x/n deberia usar el mismo ambos, mismo componente, no duplciar logica"

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Shared ODD task counter in `lib/odd/` consumed by `lib/odd-panel/odd-view.ts` and `lib/tui/odd.ts`; tests | S1, S2 | worker | this branch |

## Log

- **L1** (user): "[Image#6] [Image#7] me sale unkonow y nose porqe si odd sale task 1, no entiendo esta falta de consistencia, en teoria el contador para sus odd taks x/n deberia usar el mismo ambos, mismo componente, no duplciar logica"
- **L2** (evidence): `/odd` header uses `oddDocumentStats` + `statsHeader` in `lib/odd-panel/odd-view.ts` (`unavailable` → `0/0`); Workspaces detail uses `readOddProgress`/`parseProgressContent` in `lib/tui/odd.ts` (`unavailable` → `unknown`), both re-parsing with `parseOddTaskFile`.
- **L3** (evidence): implemented in `c34b390`. Shared `lib/odd/counter.ts` (`formatOddTaskCounter`, `oddTaskCounterForContent`, `UNKNOWN_ODD_TASK_COUNTER`), re-exported from `lib/odd/index.ts`, consumed by `lib/odd-panel/odd-view.ts` and `lib/tui/odd.ts` (duplicate parse helper removed). Both now render `unknown` for an unavailable Tasks parse and `0/0` only for a valid empty table. Focused `tests/core/odd tests/odd-panel tests/pi/tui/odd.test.ts`: 6 files / 106 tests passed. Full suite: 141 files / 1490 tests passed; typecheck clean.
