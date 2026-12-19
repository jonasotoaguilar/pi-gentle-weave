# Workspaces tags: drop `close`, rename `active` to `in progress`, close field in detail, default filter `all`

Feature: `workspace-tags-and-close-field`. Branch `skills-panel-ux-pass` (delivered alongside the skills UX pass), base `main` (`0ec42ee`).

## Specs

- **S1** — The `close` tag is removed from the Workspaces panel tags and from the status filter. The only tags are `in progress` (renamed from `active`) and `finished`. A closed worktree is no longer labeled `close`. User: "[Image#8] y mejor vamos a quitar la tag close, solo estaran tag active o mas bien \"in progrees\" le cambias el nombre, y tag \"finished\", close ya no sera una tag ni filtro."
- **S2** — In the workspace detail, a closed worktree shows, below `path`, a warning-colored line reading exactly `close worktree path removed (enter to restores)`. The close tag and the `× close — worktree path removed; enter restores it from its kept branch` header line disappear; restoring stays available through the existing `enter restore` keybinding for closed worktrees. User: "En su ligar saldra en detalle [Image#9] un campo abajo de path \"close worktree path removed\" nada mas. Con opcion a resotre sale en keybinding. Porque como esta close pareciera que es como \"cancelado\"." and "el close le pones el mismo color si de warning \"close worktree path removed (enter to restores)\" asi lo dejas, debajo de path."
- **S3** — The Workspaces status filter defaults to `all` so every workspace is visible on open. User: "Y filtro dejas por defecto activo \"all\" que se vean todos mejor."

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Remove `close` tag/filter, rename `active` tag label to `in progress`, default filter `all`; detail close field under `path`; update tests | S1-S3 | worker | this branch |

## Log

- **L1** (user): "[Image#8] y mejor vamos a quitar la tag close, solo estaran tag active o mas bien \"in progrees\" le cambias el nombre, y tag \"finished\", close ya no sera una tag ni filtro. En su ligar saldra en detalle [Image#9] un campo abajo de path \"close worktree path removed\" nada mas. Con opcion a resotre sale en keybinding. Porque como esta close pareciera que es como \"cancelado\". Y filtro dejas por defecto activo \"all\" que se vean todos mejor."
- **L2** (user correction): "el close le pones el mismo color si de warning \"close worktree path removed (enter to restores)\" asi lo dejas, debajo de path."
- **L3** (evidence): implemented in `967808a` (panel tags/filter in `lib/tui/types.ts`, `component.ts`, `view.ts`; core `lib/odd/tags.ts` unchanged, panel derives `in progress`/`finished`). Focused suite `tests/pi/tui tests/pi/tui-panel.test.ts tests/core/odd/tags.test.ts tests/core/tui`: 13 files / 127 tests passed. Full suite: 141 files / 1490 tests passed; typecheck clean; lint 0 errors. Detail warning line uses the warning role, exact text `close worktree path removed (enter to restores)` below `path`; default filter `all`; workspace legends render `[↑↓]` with no `move`.
