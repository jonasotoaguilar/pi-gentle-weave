# Panel live marker after `/new` and fixed two-row workspace legend

## Specs

- **S1** — After `/new` in the same Pi process, an own-process agent-status heartbeat must never count as "another live Pi": the left workspace glyph must not turn orange from it, and the row of the open working session must still show its live marker. User: "[Image#1] otro bin comence una nueva sesion (con n/new) y mira, a la izquierda sale naranjo pero derecha la sesion ya no, y si tengo abierta una, es la segunda, cuand orecien abri salia naranjo, pero tras iniciar la sesion "hola" luego la pare y empeze nueva con /new ahi quedo mal pintada la sesion ya no salia el circulo naranja y seguia abierta trabajando"
- **S2** — The workspace pane legend keeps a fixed two-row format so the panel never changes height while navigating: row 1 is `⇄ altern` plus the focused row's own actions, row 2 is the general keys; when the row has no own actions, row 1 shows only `⇄ altern`. User: "[Image#2] [Image#3] otra discrepancia es el altern, mira en los workspace de otros proyecto lo mueve abajo, nada que ver, aparte que cambia el formato achica el panel, quedando mal el navegar" + chosen option: "Siempre 2 filas (formato fijo): Fila 1: [⇄] altern + acciones de la fila enfocada. Fila 2: teclas generales. Si la fila no tiene acciones propias, la fila 1 muestra solo [⇄] altern. El panel nunca cambia de alto al navegar."

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Own-process heartbeat marks only the current session row live, never another-live-Pi rows (`lib/tui/loader.ts`) | S1 | inline | 24b4374 |
| T2 | Workspace legend always two rows with `⇄ altern` first on row 1 (`lib/tui/view.ts`) | S2 | inline | 67f6767 |

## Log

- **L1** (user): "[Image#1] otro bin comence una nueva sesion (con n/new) y mira, a la izquierda sale naranjo pero derecha la sesion ya no, y si tengo abierta una, es la segunda, cuand orecien abri salia naranjo, pero tras iniciar la sesion "hola" luego la pare y empeze nueva con /new ahi quedo mal pintada la sesion ya no salia el circulo naranja y seguia abierta trabajando"
- **L2** (user): "[Image#2] [Image#3] otra discrepancia es el altern, mira en los workspace de otros proyecto lo mueve abajo, nada que ver, aparte que cambia el formato achica el panel, quedando mal el navegar"
- **L3** (user): selected "Siempre 2 filas (formato fijo)" — "Fila 1: [⇄] altern + acciones de la fila enfocada. Fila 2: teclas generales. Si la fila no tiene acciones propias, la fila 1 muestra solo [⇄] altern. El panel nunca cambia de alto al navegar."
- **L4** (context): `lib/agent-status.ts` heartbeats are written by external Gentle Shell; `aliveEntriesAt` compares cwd+pid+sessionId while `liveSessionsIndex` keys by exact sessionId, so a same-process heartbeat with a lagging session id makes the workspace orange while the current row shows no live state.
- **L5** (evidence): T1 RED on `tests/core/tui/loader.test.ts` (two new tests: own-process heartbeat carrying `session-previous` at primary path and on the current managed workspace); GREEN after `lib/tui/loader.ts` excludes `process.pid` in `aliveEntriesAt` and indexes the own-process entry under the running session id in `liveSessionsIndex`. `tests/core/tui/followup.test.ts` fixture reused `process.pid` to mean "another live Pi"; changed to `process.ppid`. Risk: item 3 (shared loader helpers other-Pi markers also use).
- **L6** (evidence): T2 RED on `tests/pi/tui/legend-altern.test.ts` (fixed two-row legend and stable rendered panel height across this-project and other-project focus); GREEN after `actionLegend` always returns `[altern + own, general]` (Risk: item 3, shared legend helper). Focused `tests/core/tui tests/pi/tui`: 14 files / 165 tests passed. Full `npm run test`: 149 files / 1666 tests passed. `npm run typecheck` clean. `npx biome check` on changed files: same 2 pre-existing warnings as base, 0 errors.
- **L7** (evidence): independent `gentle-ai-verify` verdict: S1 met, S2 met, no blockers. Focused run in scratch: `tests/core/tui tests/pi/tui` 14 files / 165 tests passed; `npm run typecheck` exit 0.

