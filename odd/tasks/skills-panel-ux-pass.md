# `/skills` theme colors, 5-skill list, larger detail, hooks subsection/view, no `move` legend

Feature: `skills-panel-ux-pass`. Branch `fix/skills-panel-ux-pass`, base `main` (`0ec42ee`).

## Specs

- **S1** — Every `/skills` token is painted with the real host theme roles, matching the `pi-studio-generation` picker frame (`border`, `customMessageLabel` title, `accent` + bold keys, `selectedBg` band, muted/dim/value roles); no white/plain fallback when the theme is a class instance. User: "[Image#1] sigue mal sin color [Image#2] asi deberia verse, ese diseno, el de pi studio generation. /home/jona/dev/projects/pi-studio-generation. borde asi simple no blancos, color del tema, aqui es como azul, keybunding con color [Image#3]."
- **S2** — The `/skills` list view shows about 5 skills in its compact panel (not 3), keeping the totals header, scope badges, chips and scroll hints. User: "y que listado muestre unas 5 skills el tamano, no 3.a."
- **S3** — The skill detail view is larger than before but not exaggerated, like the Video generation detail view, so it is legible; hook rules are no longer dumped inline. The detail shows a `hooks` subsection with only the totals (`prompt`, `pretool`, `posttool`), and pressing `enter` opens a separate hooks detail view listing the configured rules (scrollable, `esc` back to detail). User: "[Image#4] el detalle deberia ser mas grande que la anterior, pero tampoco exagera, como el de video detalle, para que sea legible, esa ux ni la pensaste. Y pondrias los totale nomas de hooks, pretool, prompt, postool, en un subscecion \"hooks\" ahi no se sabe que son, y al darle enter habre otra con el detalle ahi listado."
- **S4** — No legend says `move`; the arrow token alone is shown (skills list and workspace manager). User: "[Image#5] y te dije saca eso de move, se sobreentiende que con esas se mueve"
- **S5** — The redesign is produced through the design and TUI skills: terminal-expressible artboards under `design/skills-panel-ux/`, canvas opened, and visual proof rendered before/after. User: "Como te pedi, disena, no hiciste nada de ui/ux con skills de desing y tui"

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Design artboards in `design/skills-panel-ux/` (3 directions) + canvas + feature Log link | S5 | inline | this branch |
| T2 | Fix theme binding root cause in `guardedTheme` and align paint roles with the picker reference; tests | S1 | inline | this branch |
| T3 | List 5-skill budget (12 rows), detail up to 16 rows, hooks totals subsection, hooks view on enter, updated tests | S2, S3 | inline | this branch |
| T4 | Remove `move` from skills and workspace legends; tests | S4 | inline | this branch |
| T5 | Visual proof PNG render + focused tests, typecheck, lint | S5 | inline | this branch |

## Log

- **L1** (user): "[Image#1] sigue mal sin color [Image#2] asi deberia verse, ese diseno, el de pi studio generation. /home/jona/dev/projects/pi-studio-generation. borde asi simple no blancos, color del tema, aqui es como azul, keybunding con color [Image#3]. [Image#4] el detalle deberia ser mas grande que la anterior, pero tampoco exagera, como el de video detalle, para que sea legible, esa ux ni la pensaste. Y pondrias los totale nomas de hooks, pretool, prompt, postool, en un subscecion \"hooks\" ahi no se sabe que son, y al darle enter habre otra con el detalle ahi listado. COmo te pedi, disena, no hiciste nada de ui/ux con skills de desing y tui\n\ny que listado muestre unas 5 skills el tamano, no 3.a. [Image#5] y te dije saca eso de move, se sobreentiende que con esas se mueve"
- **L2** (design): `design/skills-panel-ux/` written with three terminal-expressible directions: `01-picker-parity.html`, `02-inline-hooks-totals.html`, `03-phase-rows-focusable.html`; chosen artboard for handoff is `01-picker-parity.html` (hooks totals aligned rows + enter opens hooks view), the other two are alternatives.
- **L3** (root cause): `guardedTheme` detached `theme.fg`/`theme.bg`/`theme.bold` from the host `Theme` instance (`const fn = source[name]; fn(...)`), so class methods relying on `this` threw and the catch returned plain text — the panel rendered colorless in a real session while passing tests with object-literal themes.
- **L4** (evidence): skills panel T2-T4 implemented in `953e286` (workspace legend half in `967808a`). `npx vitest run tests/pi/skills-command.test.ts`: 23 passed. Full suite on the integrated worktree: 141 files / 1490 tests passed; `npm run typecheck` clean; `npm run lint` 0 errors (110 pre-existing warnings). Visual proof `/tmp/uxgen/skills-proof.png` rendered from the real `createSkillsPanel` with a class-based `Theme`: list 12 rows (5 skills visible + hint), detail 11 rows (hooks totals subsection), hooks view 9 rows listing rules. Canvas: `design/skills-panel-ux/` opened (chosen `01-picker-parity.html`). Slice boundary: 1571 authored changed lines across 5 commits on `skills-panel-ux-pass` plus the docs/design commit that follows.
