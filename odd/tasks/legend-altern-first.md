# Legends: plain `altern`, always first at the left in every legend

Feature: `legend-altern-first`. Branch `skills-panel-ux-pass` (delivered alongside the skills/workspace UX pass), base `main` (`0ec42ee`).

## Specs

- **S1** — Every panel legend hint that changes focus/tab/pane is spelled exactly `altern` (no `altern focus`, `altern back`, `altern candidates`, `altern sessions`, etc.). User: "[Image#18] altern focus no, dejalo solo como \"altern\""
- **S2** — The `altern` hint is always the FIRST entry at the left of every legend in which it appears (workspace manager panes/tabs, files/odd pickers, any other panel legend). User: "y es siempre la primera, a la izquerda en todas"

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Replace every `altern ...` legend hint with plain `altern` and move it to the first (leftmost) position in every legend; update tests | S1, S2 | worker | this branch |

## Log

- **L1** (user): "[Image#18] altern focus no, dejalo solo como \"altern\" y es siempre la primera, a la izquerda en todas"
- **L2** (context): Image#18 shows the Workspaces session-pane legend `[↑↓] move · [enter] resume · [x] delete · [⇄] altern back`; requirement applies to every legend where the altern hint appears, with `altern` as the leftmost token.
- **L3** (evidence): implemented in `a77596b`: every legend altern hint is exactly `⇄ altern` and leads every legend it appears in (workspace manager general/sessions/candidate legends, files list/preview legends with priority 110 compaction so it stays first at narrow widths). Focused `tests/pi/tui/legend-altern.test.ts tests/pi/files-legend.test.ts` and affected suites green (158 tests in the combined tui/files run); full suite 144 files / 1536 tests passed; typecheck clean; lint 0 errors.
