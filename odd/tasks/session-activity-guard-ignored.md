# session-activity-guard-ignored — unstarted sessions, truthful activity times, ignored-path guard

Four user-reported defects in the Workspaces panel/session registry and the primary-checkout write
guard. Branch: `fix/session-activity-guard-ignored`, base `main` at `b22f000`. User reported in
Spanish; artifacts in English per ODD. Super Yolo session permission active.

## Specs

- S1 — user, verbatim: "[Image#2] encontre algunos bugs el prinmero es crear o guarda sesins unnamed, o sea, sessiones sin lenguanes o nuevas esas no son sesionesl no deberian aparecer ni como crearse/guardarse pues nunca se iniciaron, no entran como sesion." A session that never started (header-only or notice-only file, no `session_info` name and no non-notice user message) is never created or saved in the registry, is not listed in the Workspaces panel (no `(unnamed conversation)` rows for them), and existing registry rows that prove unstarted are pruned by discovery. Started sessions remain listed and titled.
- S2 — user, verbatim: "Nose si es el plugin o gentle shell pero resume de sesion es horrible, o sea es lentisimo el que cargue, nose este plugin tiene algo que lo afecte o es de gentle-shell nativo, lo menciono prociacaso." Diagnose whether session-resume/list latency is plugin or native; remove plugin-caused blocking/synchronous work from the panel load and session discovery (cached async session facts, no per-session realpath classification for known sessions, skip unchanged files) and report what remains native Pi/Gentle Shell.
- S3 — user, verbatim: "[Image#3] [Image#4] otro punto es que los tenemos no coinciden el del panel workspace esta mal, nos si toma la de creacion en vez de ultima que se trabajo o nose, igual tienes el repo de pi, aunque deberia ser datos que pi guarda en toeria no? /home/jona/dev/upstream/pi" Session and workspace timestamps in the panel come from real Pi session data (entry timestamps from the session JSONL, as Pi stores them; header/mtime fallback), never from registry import/upsert time. A workspace row shows the most recent activity of its sessions; with no sessions it falls back to its recorded activity. Registry discovery refresh writes the real last activity timestamp.
- S4 — user, verbatim: "otro detalle es que lo del bloqueo de no escribir/edit en main es solo para archivo versionados logicamente, si edita nose un .pi/doc.md y .pi/ esta gitignorado entonces no se aplica el bloqueo, no es algo que lo versione y trenga que bloquear" The primary-checkout principal-branch write guard allows a write-family call whose target paths are all gitignored by the repository (`git check-ignore`), and still blocks tracked and untracked non-ignored paths, unreadable targets, and every other guard case unchanged.
- S5 — user, verbatim: "[Image#5] igual varias veces se equivoca en edits, nose si es porque pone mal la ruta o la recibe mal, nose, aunque no tiene sentido porque la deberia recibir y saber" Investigate repeated subagent `edit` failures ("Could not find edits[N] ... oldText must match exactly") in a managed/isolated worktree: determine whether pi-workspaces corrupts the path or input. Evidence: the path reached Pi correctly (absolute worktree path in the tool result), and the failing edit's oldText was a comment from the test file quoted against the lib file; no plugin rewrite applies to non-ODD edits inside a managed workspace. No code change; report finding.

## Tasks

| ID | Specs | Route | Commit |
|---|---|---|---|
| T1 | S1, S2, S3 | session facts reader (started/title/name/lastActivityAt, async + cache) with tests | done — commit `2a4635f`, tests/core/session/title.test.ts (9 passed) |
| T2 | S1, S2, S3 | registry upsert honors explicit lastActivityAt; discovery skips/prunes unstarted, refreshes known activity/name, skips classify for known | done — commit `2a4635f`, tests/core/session/discover.test.ts + tests/core/registry/registry.test.ts green (Risk: item 1 pruning derived registry rows) |
| T3 | S1, S3 | stop creating unstarted rows at session_start/new-conversation; register on first user turn; route/identity carry file+name; workspace touch on activity | done — commit `1569e75`, tests/pi/session-start.test.ts + session-switch.test.ts green |
| T4 | S1, S2, S3 | panel loader filters unstarted rows, uses cached async facts, workspace activity from sessions | done — commit `8473f90`, tests/core/tui/loader.test.ts (10 passed) |
| T5 | S4 | guard allows all-gitignored targets on primary principal branch; extension computes check-ignore per root; tests | done — commit `75ab967`, tests/pi/guard.test.ts + guard-ignored.test.ts (21 passed) (Risk: item 2 guard boundary) |
| T6 | S1-S4 | docs/README update, full suite, typecheck, lint, verification | done — docs committed; vitest 133 files / 1265 tests, tsc clean, biome 0 errors; verifier pending |
| T7 | S5 | investigate subagent edit failures | done — investigation only; no plugin defect (see L5) |

## Log

- L1 — user, verbatim: "[Image#2] encontre algunos bugs el prinmero es crear o guarda sesins unnamed, o sea, sessiones sin lenguanes o nuevas esas no son sesionesl no deberian aparecer ni como crearse/guardarse pues nunca se iniciaron, no entran como sesion.

Nose si es el plugin o gentle shell pero resume de sesion es horrible, o sea es lentisimo el que cargue, nose este plugin tiene algo que lo afecte o es de gentle-shell nativo, lo menciono prociacaso.

[Image#3] [Image#4] otro punto es que los tenemos no coinciden el del panel workspace esta mal, nos si toma la de creacion en vez de ultima que se trabajo o nose, igual tienes el repo de pi, aunque deberia ser datos que pi guarda en toeria no? /home/jona/dev/upstream/pi"
- L2 — user, verbatim: "otro detalle es que lo del bloqueo de no escribir/edit en main es solo para archivo versionados logicamente, si edita nose un .pi/doc.md y .pi/ esta gitignorado entonces no se aplica el bloqueo, no es algo que se versione y trenga que bloquear"
- L3 — scope decision: all four fixes authorized; tests first per rule (RED), docs updated with behavior, work-unit commits on feature branch (authorized large ODD implementation). Findings: panel slowness is plugin sync 256KiB title reads plus discovery scan; Pi's native `/resume` picker parses full JSONL files (native, outside plugin); workspace/session activity is registry creation/upsert time because discovery discards tail timestamps; guard has no gitignore awareness.
- L4 — user, verbatim: "[Image#5] igual varias veces se equivoca en edits, nose si es porque pone mal la ruta o la recibe mal, nose, aunque no tiene sentido porque la deberia recibir y saber"
- L5 — S5 investigation: session log `/home/jona/.pi/agent/sessions/--home-jona-dev-projects-pi-studio-generation--/2026-12-18T01-20-34-097Z_01a286bc-8f30-7795-aa78-84207e0398e0.jsonl:306` shows the edit path was the correct absolute isolated-worktree path; edits[0] and edits[1] applied and edits[2].oldText was a comment line that lives in the test file, not in `lib/video-generation/compose/audio.ts` (model's own thinking at :307 says so). Tool routing in pi-workspaces does not rewrite non-ODD edits; no plugin code change.
- L6 — slice boundary recorded: `2a4635f` (T1+T2), `1569e75` (T3), `75ab967` (T5 guard), `8473f90` (T4 loader), docs commit (T6+T7).
