# Panel row consistency: untagged primary, live primary session, files scope, empty rows, session-driven colors

Feature: `panel-row-consistency`. Branch `panel-row-consistency`, base `main` (`b5901c1`).

## Specs

- **S1** — No tag on the primary checkout: the primary checkout row carries no panel tag (no `● in progress` / `✓ finished` / `○ unfinished` chip in the detail title, no tag word on the row), is never counted in the header tag totals (`N in progress`, `N finished`, `N unfinished`), and stays visible in the list under every tag filter (search still matches its label like any other row). It is the only row allowed to be empty (zero sessions) and still listed. User: "checkout principal no lleva tag, no es in prgress, no tiene niguna tag ahi." and "solo chechout principal puede estar vacio y estar visible en el listado".
- **S2** — Live current session in the primary checkout: a session running in the primary checkout appears immediately under the primary checkout's Sessions list (current session marker blue) even before it is renamed or its transcript file is readable; when an ODD write creates/routes to a workspace, the session association moves it to that workspace row instead. User: "y no se actualiza bien, aqui debio agregarse esta sesion enseguida, pues esta en principal y moverse si es que creas un odd".
- **S3** — `/files` is only for the current project: rows belonging to another project in the all-projects view never show the `enter files` keybinding hint and Enter on them never opens `/files` (no `/files <path>` call and no `Unknown option` error). The primary checkout and workspaces of the current project keep `enter files`. User: "tambien en alt files me [Image#4] no deberia dejarme el enter para abrir panel filesde otros proyectos, ahi no deberia salir keybinding, files es solo para el proeycto actual".
- **S4** — Only the primary checkout may be empty and listed: a non-primary workspace row with zero sessions (including unmanaged worktrees) is omitted from the panel list; the primary checkout row stays visible with zero sessions. User: "ahi en otro salio un workspace vacio lo cual no deberia ser posible, solo chechout principal puede estar vacio y estar visible en el listado".
- **S5** — Workspace color derives from its sessions: a workspace row is painted blue (`accent`) only when one of its session rows is blue (`isCurrent`), and stays orange (`warning`) when a live/open session is there; a workspace with only idle/hollow sessions is muted, never blue. User: "ahi me marca azul pero a la derecha no hay ninguna sesion azul, tampoco tiene sentido, el azul del wrokspace es en base a la sesion hay uno azul, o si esta naranjo wokspace queda naranjo".

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Untag primary checkout: `primaryTagState` no tags, `panelTagOf` null for primary, exclude from counts, always visible under filters, no chip, docs comments | S1-S4 | inline | pending |
| T2 | Include live current session in primary (and bound workspace) sessions immediately; keep move via association | S2 | inline | pending |
| T3 | Restrict `enter files` hint and Enter/files action to rows of the current project in view, component and actions | S3 | inline | pending |
| T4 | Hide zero-session non-primary rows (unmanaged empty worktrees) from the loader list | S4 | inline | pending |
| T5 | Derive workspace row glyph color from session rows (blue only with a blue session, orange with open) | S5 | inline | pending |

## Log

- **L1** (user): "checkout principal no lleva tag, no es in prgress, no tiene niguna tag ahi."
- **L2** (user): "y no se actualiza bien, aqui debio agregarse esta sesion enseguida, pues esta en principal y moverse si es que creas un odd"
- **L3** (user): "tambien en alt files me [Image#4] no deberia dejarme el enter para abrir panel filesde otros proyectos, ahi no deberia salir keybinding, files es solo para el proeycto actual"
- **L4** (user): "ahi en otro salio un workspace vacio lo cual no deberia ser posible, solo chechout principal puede estar vacio y estar visible en el listado"
- **L5** (user): "ahi me marca azul pero a la derecha no hay ninguna sesion azul, tampoco tiene sentido, el azul del wrokspace es en base a la sesion hay uno azul, o si esta naranjo wokspace queda naranjo"
