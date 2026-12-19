# Panel UX follow-ups: legends, default filter, aligned close fact and finished sentence

Feature: `panel-ux-followups`. Branch `feat/shared-odd-worktrees`, base `main` (`e1bab2b`).

## Specs

- **S1** — The `/skills` list legend names the navigation arrows: `↑↓ navigate · enter open · esc close` (no `move` word; the hooks view keeps `↑↓ scroll` when scrollable). User: "[Image#23] en skill de hecho pusiste felecha pero no texto, falto \"navigate\" ahi".
- **S2** — Workspace manager legends drop the arrow token entirely (no `↑↓` glyph, no `move`/`navigate` text) while `⇄ altern` stays first at the left; the arrow keys keep working as unadvertised accelerators. User: "[Image#24] en workpace sigue colandote el icono, sacaste texto perod ejaste el icno de flechas arriba/abajo".
- **S3** — Workspace status filter default is `in progress` (not `all`); `F` cycles `in progress → finished → unfinished → all → in progress`, and the header shows only the active bucket's count under a single filter and all three under `all`. User: "[Image#25] y en workpace panel mejor cambiemos para que por defecto el filtro sea solo muestre \"in progres\" luego alterna a solo \"finished\" y luego \"all\"" (final order includes `unfinished` per the `unfinished` tag feature).
- **S4** — The closed-worktree detail renders the close state as an aligned fact row: label `close` in the normal label column (same alignment as `branch`/`activity`/`path`), value `worktree path removed (enter to restores)` in the warning role. User: "[Image#27] y en mensaje close esta bien pero pon el marge ... path ... close worktree path removed (enter to restores) asi, alineados".
- **S5** — The redundant detail sentence `✓ finished — all ODD tasks are done` is removed for every finished workspace (open or closed); the `finished` tag/chip and the tasks counter remain. User: "✓ finished — all ODD tasks are done y borra eso de los finished, se pyuede ver ahi en info que estan todas las taks listas, y tag finished ya salen [Image#28]".

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Skills `↑↓ navigate`, workspace legends without any arrow token, default filter `in progress` with `in progress → finished → unfinished → all`, aligned `close` fact row, remove redundant finished sentence; tests + docs | S1-S5 | inline | c567c82, 6494053 |

## Log

- **L1** (user): "[Image#23] en skill de hecho pusiste felecha pero no texto, falto \"navigate\" ahi" and "[Image#24] en workpace sigue colandote el icono, sacaste texto perod ejaste el icno de flechas arriba/abajo" and "[Image#25] y en workpace panel mejor cambiemos para que por defecto el filtro sea solo muestre \"in progres\" luego alterna a solo \"finished\" y luego \"all\"" and "[Image#27] y en mensaje close esta bien pero pon el marge ... asi, alineados" and "✓ finished — all ODD tasks are done y borra eso de los finished, se pyuede ver ahi en info que estan todas las taks listas, y tag finished ya salen [Image#28]"
- **L2** (evidence): inline edits in `lib/skills/skills-panel.ts` (`LIST_FOOTER` text `↑↓ navigate`), `lib/tui/view.ts` (`actionLegend` drops `↑↓` tokens; aligned close fact; finished sentence removed; filter fallback `in progress`), `lib/tui/component.ts` (`tagFilter` default / `TAG_FILTERS` order), and updated tests (`skills-command`, tui legend/keys/integrations/filter/followup/per-odd-rows). Focused `tests/pi/tui tests/core/tui tests/pi/skills-command.test.ts`: 15 files / 162 tests passed.
